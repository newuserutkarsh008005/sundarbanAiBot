import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = '';
process.env.INGESTION_API_KEY = '';

const { createPredictionService } = await import('../src/modules/prediction/prediction.service.js');
const { AppError } = await import('../src/utils/AppError.js');
const { samplePrediction } = await import('./helpers/predictionSample.js');

const opts = (o = {}) => ({ minConfidence: 'low', seed: 7, ...o });

function countingRunner(impl = async () => samplePrediction()) {
  const calls = [];
  const run = async (options) => {
    calls.push(options);
    return impl(options);
  };
  return { run, calls };
}

describe('prediction service', () => {
  test('returns the validated, frozen prediction', async () => {
    const { run } = countingRunner();
    const result = await createPredictionService({ runPrediction: run }).getMad1Quiz1Prediction(opts());
    assert.equal(result.method.benchmark, 'recency_ewma');
    assert.deepEqual(result.baseline.paperTotals.map((p) => p.totalMarks), [45, 39]);
    assert.ok(Object.isFrozen(result));
  });

  test('caches per option set and passes options to the runner', async () => {
    const { run, calls } = countingRunner();
    const service = createPredictionService({ runPrediction: run });
    await service.getMad1Quiz1Prediction(opts());
    await service.getMad1Quiz1Prediction(opts());
    await service.getMad1Quiz1Prediction(opts({ term: 'jan' }));
    await service.getMad1Quiz1Prediction(opts({ seed: 8 }));
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[1], opts({ term: 'jan' }));
    await service.getMad1Quiz1Prediction(opts({ targetTotal: 40 }));
    await service.getMad1Quiz1Prediction(opts({ targetTotal: 40 }));
    assert.equal(calls.length, 4, 'targetTotal is part of the cache key');
    assert.deepEqual(calls[3], opts({ targetTotal: 40 }));
  });

  test('concurrent identical requests share one run (single flight)', async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const { run, calls } = countingRunner(async () => {
      await gate;
      return samplePrediction();
    });
    const service = createPredictionService({ runPrediction: run });
    const all = Promise.all([1, 2, 3].map(() => service.getMad1Quiz1Prediction(opts())));
    release();
    const [a, b, c] = await all;
    assert.equal(calls.length, 1);
    assert.equal(a, b);
    assert.equal(b, c);
  });

  test('failures are not cached', async () => {
    let fail = true;
    const { run, calls } = countingRunner(async () => {
      if (fail) throw new AppError(503, 'PREDICTION_UNAVAILABLE', 'down');
      return samplePrediction();
    });
    const service = createPredictionService({ runPrediction: run });
    await assert.rejects(service.getMad1Quiz1Prediction(opts()), { statusCode: 503, code: 'PREDICTION_UNAVAILABLE' });
    fail = false;
    const result = await service.getMad1Quiz1Prediction(opts());
    assert.equal(result.subjectCode, 'MAD1');
    assert.equal(calls.length, 2);
  });

  test('malformed runner output becomes a 500 PREDICTION_FAILED, not a validation error', async () => {
    const bad = [
      samplePrediction({ method: { benchmark: 'logistic_ridge', seed: 7, minConfidence: 'low' } }),
      samplePrediction({ predictions: [{ ...samplePrediction().predictions[0], range: { p10: 9, p50: 5, p90: 7 } }] }),
      samplePrediction({ predictions: [{ ...samplePrediction().predictions[0], pAppear: 1.5 }] }),
      samplePrediction({ caveats: [] }),
      // ranges without the approximate label must never be served
      samplePrediction({ predictions: [{ ...samplePrediction().predictions[0], range: { p10: 8, p50: 12, p90: 17 } }] }),
      samplePrediction({ predictions: [{ ...samplePrediction().predictions[0], shareRange: { p10: 0.5, p50: 0.2, p90: 0.4, approximate: true } }] }),
      samplePrediction({ method: { ...samplePrediction().method, rangesQuality: 'HIGH' } }),
      samplePrediction({ totalLabelledMarks: { p10: 8, p50: 12, p90: 17, cap: 45 } }),
      { not: 'a prediction' },
    ];
    for (const payload of bad) {
      const service = createPredictionService({ runPrediction: async () => payload });
      await assert.rejects(service.getMad1Quiz1Prediction(opts()), (err) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.statusCode, 500);
        assert.equal(err.code, 'PREDICTION_FAILED');
        return true;
      });
    }
  });

  test('evicts the oldest entry beyond maxCacheEntries', async () => {
    const { run, calls } = countingRunner();
    const service = createPredictionService({ runPrediction: run, maxCacheEntries: 2 });
    for (const seed of [1, 2, 3]) await service.getMad1Quiz1Prediction(opts({ seed }));
    await service.getMad1Quiz1Prediction(opts({ seed: 3 }));
    assert.equal(calls.length, 3);
    await service.getMad1Quiz1Prediction(opts({ seed: 1 }));
    assert.equal(calls.length, 4);
  });
});
