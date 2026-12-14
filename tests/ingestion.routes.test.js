import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';

// Never let a developer's .env reach the tests (loadEnvFile does not override set vars).
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = '';
process.env.INGESTION_API_KEY = '';

const { createApp } = await import('../src/app.js');
const { createIngestionService } = await import('../src/modules/ingestion/ingestion.service.js');
const { seededRepo, validPaper, silentLogger, FIXED_NOW } = await import('./helpers/fakeIngestionRepo.js');

const TEST_KEY = 'test-only-ingestion-key-0123456789';
const upCheck = async () => ({ status: 'up', latencyMs: 1 });

async function start(options) {
  const server = createApp({ checkDatabase: upCheck, ...options }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

const post = (baseUrl, body, headers = {}, query = '') =>
  fetch(`${baseUrl}/api/v1/ingestion/papers${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

describe('ingestion with no INGESTION_API_KEY configured', () => {
  let server;
  let baseUrl;
  before(async () => {
    const service = createIngestionService({ repo: seededRepo(), now: FIXED_NOW, logger: silentLogger });
    ({ server, baseUrl } = await start({ ingestionService: service, ingestionApiKey: undefined }));
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  test('fails closed with 503 INGESTION_NOT_CONFIGURED, even with a header', async () => {
    const res = await post(baseUrl, validPaper(), { 'x-ingestion-key': 'anything-at-all-here' });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'INGESTION_NOT_CONFIGURED');
  });
});

describe('ingestion API with a configured key', () => {
  let server;
  let baseUrl;
  let repo;
  const auth = { 'x-ingestion-key': TEST_KEY };

  before(async () => {
    repo = seededRepo();
    const service = createIngestionService({ repo, now: FIXED_NOW, logger: silentLogger });
    ({ server, baseUrl } = await start({ ingestionService: service, ingestionApiKey: TEST_KEY }));
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  test('missing or wrong key → 401 and the key is never echoed', async () => {
    for (const headers of [{}, { 'x-ingestion-key': 'wrong' }, { 'x-ingestion-key': `${TEST_KEY}x` }]) {
      const res = await post(baseUrl, validPaper(), headers);
      assert.equal(res.status, 401);
      const text = await res.text();
      assert.equal(JSON.parse(text).error.code, 'UNAUTHORIZED');
      assert.ok(!text.includes(TEST_KEY));
    }
    const get = await fetch(`${baseUrl}/api/v1/ingestion/jobs/01900000-0000-7000-8000-000000000000`);
    assert.equal(get.status, 401);
  });

  test('authentication runs before JSON parsing', async () => {
    const res = await post(baseUrl, '{not json');
    assert.equal(res.status, 401);
  });

  test('malformed JSON with a valid key → 400 INVALID_JSON and no job', async () => {
    const jobsBefore = repo.state.jobs.size;
    const res = await post(baseUrl, '{not json', auth);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_JSON');
    assert.equal(repo.state.jobs.size, jobsBefore);
  });

  test('JSON array body → 422 (rejected by the contract, job recorded)', async () => {
    const res = await post(baseUrl, '[1,2]', auth);
    assert.equal(res.status, 422);
    const body = await res.json();
    assert.equal(body.error.code, 'INGESTION_VALIDATION_FAILED');
  });

  test('dry run → 200 VALID with no job created', async () => {
    const jobsBefore = repo.state.jobs.size;
    const res = await post(baseUrl, validPaper(), auth, '?dryRun=true');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.predictedOutcome, 'CREATED');
    assert.equal(repo.state.jobs.size, jobsBefore);
  });

  test('upload → 201, re-upload → 200 DUPLICATE, GET job report', async () => {
    const created = await post(baseUrl, validPaper(), auth);
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    assert.equal(createdBody.outcome, 'CREATED');

    const dup = await post(baseUrl, validPaper(), auth);
    assert.equal(dup.status, 200);
    assert.equal((await dup.json()).existingPaperId, createdBody.paper.id);

    const job = await fetch(`${baseUrl}/api/v1/ingestion/jobs/${createdBody.jobId}`, { headers: auth });
    assert.equal(job.status, 200);
    const jobBody = await job.json();
    assert.equal(jobBody.status, 'SUCCEEDED');
    assert.equal(jobBody.rawPayload, undefined);

    const withPayload = await fetch(`${baseUrl}/api/v1/ingestion/jobs/${createdBody.jobId}?includePayload=true`, { headers: auth });
    assert.deepEqual((await withPayload.json()).rawPayload, validPaper());
  });

  test('validation failure → 422 envelope with jobId and issues', async () => {
    const body = validPaper();
    body.paper.totalMarks = 12;
    const res = await post(baseUrl, body, auth);
    assert.equal(res.status, 422);
    const { error } = await res.json();
    assert.equal(error.code, 'INGESTION_VALIDATION_FAILED');
    assert.equal(error.details.errors[0].code, 'TOTAL_MARKS_MISMATCH');
    assert.ok(error.details.jobId);
    assert.ok(error.requestId);
  });

  test('unknown job → 404', async () => {
    const res = await fetch(`${baseUrl}/api/v1/ingestion/jobs/01900000-0000-7000-8000-00000000ffff`, { headers: auth });
    assert.equal(res.status, 404);
  });
});

describe('ingestion with no database configured', () => {
  let server;
  let baseUrl;
  before(async () => {
    ({ server, baseUrl } = await start({ ingestionApiKey: TEST_KEY })); // default service, DATABASE_URL empty
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  test('→ 503 DATABASE_UNAVAILABLE', async () => {
    const res = await post(baseUrl, validPaper(), { 'x-ingestion-key': TEST_KEY });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'DATABASE_UNAVAILABLE');
  });
});
