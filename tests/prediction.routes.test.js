import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = '';
process.env.INGESTION_API_KEY = '';

const { createApp } = await import('../src/app.js');
const { createPredictionService } = await import('../src/modules/prediction/prediction.service.js');
const { AppError } = await import('../src/utils/AppError.js');
const { samplePrediction } = await import('./helpers/predictionSample.js');

const upCheck = async () => ({ status: 'up', latencyMs: 1 });
const URL_PATH = '/api/v1/predictions/mad1/quiz-1';

async function start(runPrediction) {
  const calls = [];
  const predictionService = createPredictionService({
    runPrediction: async (options) => {
      calls.push(options);
      return runPrediction(options);
    },
  });
  const server = createApp({ checkDatabase: upCheck, predictionService }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, calls, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

describe(`GET ${URL_PATH}`, () => {
  let ctx;
  before(async () => {
    ctx = await start(async (options) => samplePrediction({ target: { term: options.term ?? 'sep', after: '2023-05' } }));
  });
  after(() => new Promise((resolve) => ctx.server.close(resolve)));

  test('200 with the prediction contract and default options', async () => {
    const res = await fetch(ctx.baseUrl + URL_PATH);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.subjectCode, 'MAD1');
    assert.equal(body.method.benchmark, 'recency_ewma');
    const p = body.predictions[0];
    for (const k of ['topic', 'pAppear', 'expectedMarks', 'range', 'comparison']) assert.ok(k in p, k);
    assert.deepEqual(Object.keys(p.range), ['p10', 'p50', 'p90', 'approximate']);
    assert.deepEqual(ctx.calls.at(-1), { minConfidence: 'low', seed: 7 });
  });

  test('passes validated query options through, coercing seed', async () => {
    const res = await fetch(`${ctx.baseUrl}${URL_PATH}?term=jan&minConfidence=high&seed=42`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).target.term, 'jan');
    assert.deepEqual(ctx.calls.at(-1), { term: 'jan', minConfidence: 'high', seed: 42 });
  });

  test('targetTotal is optional, coerced and passed through', async () => {
    const res = await fetch(`${ctx.baseUrl}${URL_PATH}?targetTotal=40`);
    assert.equal(res.status, 200);
    assert.deepEqual(ctx.calls.at(-1), { minConfidence: 'low', seed: 7, targetTotal: 40 });
  });

  test('ranges reach the client labelled approximate', async () => {
    const body = await (await fetch(`${ctx.baseUrl}${URL_PATH}?seed=11`)).json();
    assert.equal(body.method.rangesQuality, 'APPROXIMATE AND UNCERTAIN');
    assert.equal(body.predictions[0].range.approximate, true);
    assert.equal(body.predictions[0].shareRange.approximate, true);
    assert.equal(typeof body.predictions[0].expectedShareOfPaper, 'number');
  });

  for (const [label, query] of [
    ['zero targetTotal', 'targetTotal=0'],
    ['negative targetTotal', 'targetTotal=-5'],
    ['targetTotal above 200', 'targetTotal=500'],
    ['non-numeric targetTotal', 'targetTotal=abc'],
    ['unknown term', 'term=dec'],
    ['unknown minConfidence', 'minConfidence=none'],
    ['non-integer seed', 'seed=1.5'],
    ['negative seed', 'seed=-1'],
    ['non-numeric seed', 'seed=abc'],
    ['unknown key', 'foo=1'],
  ]) {
    test(`400 VALIDATION_ERROR for ${label}`, async () => {
      const before = ctx.calls.length;
      const res = await fetch(`${ctx.baseUrl}${URL_PATH}?${query}`);
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.error.code, 'VALIDATION_ERROR');
      assert.ok(Array.isArray(body.error.details));
      assert.ok(body.error.requestId);
      assert.equal(ctx.calls.length, before, 'runner must not be called');
    });
  }

  test('existing routes still work alongside predictions', async () => {
    const res = await fetch(`${ctx.baseUrl}/api/v1/health`);
    assert.equal(res.status, 200);
    assert.equal((await fetch(`${ctx.baseUrl}/api/v1/predictions/mad1/quiz-2`)).status, 404);
  });
});

describe('prediction errors map to the standard error shape', () => {
  for (const [status, code] of [
    [503, 'PREDICTION_UNAVAILABLE'],
    [500, 'PREDICTION_FAILED'],
  ]) {
    test(`${status} ${code}`, async () => {
      const ctx = await start(async () => {
        throw new AppError(status, code, 'nope');
      });
      try {
        const res = await fetch(ctx.baseUrl + URL_PATH);
        assert.equal(res.status, status);
        const body = await res.json();
        assert.equal(body.error.code, code);
        assert.ok(body.error.requestId);
      } finally {
        await new Promise((resolve) => ctx.server.close(resolve));
      }
    });
  }

  test('malformed predictor output is a 500, never served', async () => {
    const ctx = await start(async () => ({ subjectCode: 'MAD1' }));
    try {
      const res = await fetch(ctx.baseUrl + URL_PATH);
      assert.equal(res.status, 500);
      assert.equal((await res.json()).error.code, 'PREDICTION_FAILED');
    } finally {
      await new Promise((resolve) => ctx.server.close(resolve));
    }
  });
});
