import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';

// Configure the environment before the app (and its config) is imported.
// DATABASE_URL is forced empty so a developer's .env can never make tests
// touch a real database (loadEnvFile does not override variables already set).
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = '';

const { createApp } = await import('../src/app.js');

async function startServer(app) {
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

describe('without a configured database (default app)', () => {
  let server;
  let baseUrl;

  before(async () => {
    ({ server, baseUrl } = await startServer(createApp()));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  test('GET /api/v1/health is 200 and reports the database as not_configured', async () => {
    const res = await fetch(`${baseUrl}/api/v1/health`);
    assert.equal(res.status, 200);

    const body = await res.json();
    assert.equal(body.status, 'degraded');
    assert.deepEqual(body.database, { status: 'not_configured' });
    assert.equal(body.environment, 'test');
    assert.equal(typeof body.version, 'string');
    assert.equal(typeof body.uptimeSeconds, 'number');
    assert.ok(!Number.isNaN(Date.parse(body.timestamp)));
  });

  test('GET /api/v1/health/ready is 503 when no database is configured', async () => {
    const res = await fetch(`${baseUrl}/api/v1/health/ready`);
    assert.equal(res.status, 503);

    const body = await res.json();
    assert.equal(body.status, 'not_ready');
    assert.equal(body.database.status, 'not_configured');
  });

  test('every response carries an X-Request-Id', async () => {
    const res = await fetch(`${baseUrl}/api/v1/health`);
    assert.match(res.headers.get('x-request-id'), /^[\w.-]+$/);
  });

  test('a well-formed incoming X-Request-Id is echoed back', async () => {
    const res = await fetch(`${baseUrl}/api/v1/health`, { headers: { 'X-Request-Id': 'trace-123' } });
    assert.equal(res.headers.get('x-request-id'), 'trace-123');
  });

  test('unknown routes return a 404 error envelope', async () => {
    const res = await fetch(`${baseUrl}/api/v1/does-not-exist`);
    assert.equal(res.status, 404);

    const body = await res.json();
    assert.equal(body.error.code, 'NOT_FOUND');
    assert.equal(body.error.requestId, res.headers.get('x-request-id'));
  });

  test('malformed JSON bodies return 400 INVALID_JSON', async () => {
    const res = await fetch(`${baseUrl}/api/v1/health`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"broken": ',
    });
    assert.equal(res.status, 400);

    const body = await res.json();
    assert.equal(body.error.code, 'INVALID_JSON');
  });

  test('the X-Powered-By header is not sent', async () => {
    const res = await fetch(`${baseUrl}/api/v1/health`);
    assert.equal(res.headers.get('x-powered-by'), null);
  });
});

describe('with an injected database check', () => {
  let state;
  let server;
  let baseUrl;

  before(async () => {
    state = { result: { status: 'up', latencyMs: 3 } };
    ({ server, baseUrl } = await startServer(createApp({ checkDatabase: async () => state.result })));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  test('health is ok and ready is 200 when the database is up', async () => {
    state.result = { status: 'up', latencyMs: 3 };

    const health = await (await fetch(`${baseUrl}/api/v1/health`)).json();
    assert.equal(health.status, 'ok');
    assert.deepEqual(health.database, { status: 'up', latencyMs: 3 });

    const ready = await fetch(`${baseUrl}/api/v1/health/ready`);
    assert.equal(ready.status, 200);
    assert.equal((await ready.json()).status, 'ready');
  });

  test('health stays 200 (degraded) but ready is 503 when the database is down', async () => {
    state.result = { status: 'down', latencyMs: 2000, error: 'TIMEOUT' };

    const health = await fetch(`${baseUrl}/api/v1/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, 'degraded');

    const ready = await fetch(`${baseUrl}/api/v1/health/ready`);
    assert.equal(ready.status, 503);
    const body = await ready.json();
    assert.equal(body.status, 'not_ready');
    assert.equal(body.database.error, 'TIMEOUT');
  });
});
