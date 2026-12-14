import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = '';

const { checkDatabase, getPrisma, disconnectDatabase } = await import('../src/config/database.js');

/** Minimal stand-in for PrismaClient's tagged-template $queryRaw. */
const fakeClient = (impl) => ({ $queryRaw: (..._args) => impl() });

describe('checkDatabase', () => {
  test('returns not_configured when there is no client', async () => {
    assert.deepEqual(await checkDatabase({ client: null }), { status: 'not_configured' });
  });

  test('returns up with a latency when SELECT 1 succeeds', async () => {
    const result = await checkDatabase({ client: fakeClient(async () => [{ '?column?': 1 }]) });
    assert.equal(result.status, 'up');
    assert.equal(typeof result.latencyMs, 'number');
    assert.equal(result.error, undefined);
  });

  test('returns down with only the error code when the query fails', async () => {
    const failing = fakeClient(async () => {
      const err = new Error("Can't reach database server at secret-host.neon.tech:5432");
      err.code = 'P1001';
      throw err;
    });

    const result = await checkDatabase({ client: failing });
    assert.equal(result.status, 'down');
    assert.equal(result.error, 'P1001');
    assert.ok(!JSON.stringify(result).includes('secret-host'), 'must not leak connection details');
  });

  test('returns down with TIMEOUT when the database does not answer in time', async () => {
    const hanging = fakeClient(() => new Promise(() => {}));
    const result = await checkDatabase({ client: hanging, timeoutMs: 50 });
    assert.equal(result.status, 'down');
    assert.equal(result.error, 'TIMEOUT');
  });
});

describe('shared client without DATABASE_URL', () => {
  test('getPrisma returns null and disconnect is a safe no-op', async () => {
    assert.equal(getPrisma(), null);
    await disconnectDatabase();
  });
});
