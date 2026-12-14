import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyNeonDevBranch, redact } from '../scripts/lib/neon-guard.js';

// Entirely fake values — no network: fetch is replaced by an in-memory Neon API.
const ENV = {
  NEON_API_KEY: 'fake-api-key',
  NEON_PROJECT_ID: 'fake-project-123',
  DATABASE_URL: 'postgresql://u:p@ep-fake-dev-1-pooler.region.aws.neon.tech/appdb?sslmode=require',
  DIRECT_URL: 'postgresql://u:p@ep-fake-dev-1.region.aws.neon.tech/appdb?sslmode=require',
};

function fakeNeon({ branches, endpoints }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method });
    const path = new URL(url).pathname.replace('/api/v2', '');
    let body;
    if (path === '/projects/fake-project-123/endpoints') body = { endpoints };
    const match = /^\/projects\/fake-project-123\/branches\/(.+)$/.exec(path);
    if (match) body = { branch: branches[match[1]] };
    return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
  };
  return { fetchImpl, calls };
}

const neon = () =>
  fakeNeon({
    endpoints: [
      { id: 'ep-fake-main-0', branch_id: 'br-main', type: 'read_write' },
      { id: 'ep-fake-dev-1', branch_id: 'br-dev', type: 'read_write' },
    ],
    branches: {
      'br-main': { id: 'br-main', name: 'main', default: true },
      'br-dev': { id: 'br-dev', name: 'dev-ingestion-test', default: false },
    },
  });

test('accepts the non-default dev branch and uses only GET requests', async () => {
  const { fetchImpl, calls } = neon();
  const result = await verifyNeonDevBranch({ env: ENV, fetchImpl });
  assert.deepEqual(result, { branchName: 'dev-ingestion-test', isDefault: false, database: 'appdb', explicitlyAuthorized: false });
  assert.ok(calls.every((c) => c.method === 'GET'));
});

test('refuses the default/main branch', async () => {
  const { fetchImpl } = neon();
  const env = {
    ...ENV,
    DATABASE_URL: ENV.DATABASE_URL.replace('ep-fake-dev-1', 'ep-fake-main-0'),
    DIRECT_URL: ENV.DIRECT_URL.replace('ep-fake-dev-1', 'ep-fake-main-0'),
  };
  await assert.rejects(verifyNeonDevBranch({ env, fetchImpl }), /DEFAULT branch "main"/);
});

test('refuses legacy primary flag, wrong branch name, and forbidden names', async () => {
  const make = (branch) =>
    fakeNeon({ endpoints: [{ id: 'ep-fake-dev-1', branch_id: 'b', type: 'read_write' }], branches: { b: { id: 'b', ...branch } } }).fetchImpl;
  await assert.rejects(verifyNeonDevBranch({ env: ENV, fetchImpl: make({ name: 'dev-ingestion-test', primary: true }) }), /DEFAULT/);
  await assert.rejects(verifyNeonDevBranch({ env: ENV, fetchImpl: make({ name: 'other-dev', default: false }) }), /expected "dev-ingestion-test"/);
  await assert.rejects(verifyNeonDevBranch({ env: ENV, fetchImpl: make({ name: 'production', default: false }) }), /named "production"/);
});

test('refuses mismatched endpoints, pooled DIRECT_URL, non-Neon hosts, missing settings, production', async () => {
  const { fetchImpl } = neon();
  const cases = [
    [{ DATABASE_URL: ENV.DATABASE_URL.replace('ep-fake-dev-1', 'ep-fake-main-0') }, /different Neon endpoints/],
    [{ DIRECT_URL: ENV.DATABASE_URL }, /pooled/],
    [{ DATABASE_URL: 'postgresql://u:p@localhost/x', DIRECT_URL: 'postgresql://u:p@localhost/x' }, /not point to a Neon host/],
    [{ DIRECT_URL: ENV.DIRECT_URL.replace('/appdb', '/other') }, /different databases/],
    [{ NEON_API_KEY: '' }, /NEON_API_KEY is not set/],
    [{ NEON_PROJECT_ID: undefined }, /NEON_PROJECT_ID is not set/],
    [{ NODE_ENV: 'production' }, /production/],
  ];
  for (const [patch, pattern] of cases) {
    await assert.rejects(verifyNeonDevBranch({ env: { ...ENV, ...patch }, fetchImpl }), pattern);
  }
  const unknown = fakeNeon({ endpoints: [], branches: {} }).fetchImpl;
  await assert.rejects(verifyNeonDevBranch({ env: ENV, fetchImpl: unknown }), /not found in NEON_PROJECT_ID/);
});

test('error messages never contain the URL, host or password', async () => {
  const { fetchImpl } = neon();
  const env = { ...ENV, DIRECT_URL: ENV.DATABASE_URL };
  const err = await verifyNeonDevBranch({ env, fetchImpl }).catch((e) => e);
  assert.ok(!/ep-fake|neon\.tech|u:p/.test(err.message));
  assert.equal(redact(`at ${ENV.DIRECT_URL} or ep-x.region.aws.neon.tech:5432`), 'at postgresql://<redacted> or <redacted-host>');
});

const MAIN_ENV = {
  ...ENV,
  DATABASE_URL: ENV.DATABASE_URL.replace('ep-fake-dev-1', 'ep-fake-main-0'),
  DIRECT_URL: ENV.DIRECT_URL.replace('ep-fake-dev-1', 'ep-fake-main-0'),
};
const AUTH = { NEON_EXPECTED_BRANCH: 'main', NEON_EXPECTED_DATABASE: 'appdb', NEON_AUTHORIZE_PROTECTED_BRANCH: 'main' };

test('explicit authorization: default branch accepted only with exact branch + database + authorization', async () => {
  const { fetchImpl } = neon();
  const result = await verifyNeonDevBranch({ env: { ...MAIN_ENV, ...AUTH }, fetchImpl });
  assert.deepEqual(result, { branchName: 'main', isDefault: true, database: 'appdb', explicitlyAuthorized: true });
});

test('explicit authorization cannot be partial or point elsewhere', async () => {
  const { fetchImpl } = neon();
  const cases = [
    [{ NEON_EXPECTED_BRANCH: 'main', NEON_EXPECTED_DATABASE: 'appdb' }, /DEFAULT branch "main"/], // no authorization
    [{ NEON_EXPECTED_BRANCH: 'main', NEON_AUTHORIZE_PROTECTED_BRANCH: 'main' }, /requires .*NEON_EXPECTED_DATABASE/], // no database pin
    [{ ...AUTH, NEON_AUTHORIZE_PROTECTED_BRANCH: 'other' }, /requires NEON_EXPECTED_BRANCH with the same name/],
    [{ ...AUTH, NEON_EXPECTED_DATABASE: 'neondb' }, /Database is "appdb", expected "neondb"/],
    [{ NEON_EXPECTED_BRANCH: 'staging', NEON_EXPECTED_DATABASE: 'appdb', NEON_AUTHORIZE_PROTECTED_BRANCH: 'staging' }, /DEFAULT branch "main"/],
  ];
  for (const [patch, pattern] of cases) {
    await assert.rejects(verifyNeonDevBranch({ env: { ...MAIN_ENV, ...patch }, fetchImpl }), pattern);
  }
  // Authorization for main does not let the dev endpoint pass as "main".
  await assert.rejects(verifyNeonDevBranch({ env: { ...ENV, ...AUTH }, fetchImpl }), /Branch is "dev-ingestion-test", expected "main"/);
});
