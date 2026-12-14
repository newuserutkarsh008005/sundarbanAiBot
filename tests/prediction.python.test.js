// End-to-end: the real Python runner + predictor.py on the synthetic fixture baseline (no real paper content).
// Skipped when PYTHON_BIN / python3 lacks numpy, scipy or scikit-learn.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = '';
process.env.INGESTION_API_KEY = '';

const { createPythonPredictionRunner } = await import('../src/modules/prediction/prediction.runner.js');
const { createPredictionService } = await import('../src/modules/prediction/prediction.service.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts/pyq/predict/predictor.py');
const FIXTURE = path.join(ROOT, 'tests/fixtures/prediction/baseline-synthetic');
const PYTHON = process.env.PYTHON_BIN || 'python3';
const probe = spawnSync(PYTHON, ['-I', '-c', 'import numpy, scipy, sklearn'], { stdio: 'ignore' });
const skip = probe.status === 0 ? false : `${PYTHON} with numpy/scipy/scikit-learn is not available`;

const runner = (o = {}) => createPythonPredictionRunner({ pythonBin: PYTHON, scriptPath: SCRIPT, baselineDir: FIXTURE, ...o });

describe('python prediction runner (synthetic fixture)', { skip }, () => {
  test('produces a schema-valid prediction preserving 45/39 totals', async () => {
    const service = createPredictionService({ runPrediction: runner() });
    const result = await service.getMad1Quiz1Prediction({ minConfidence: 'low', seed: 7 });
    assert.equal(result.method.benchmark, 'recency_ewma');
    assert.equal(result.backtest.benchmark, 'recency_ewma');
    assert.deepEqual(result.baseline.paperTotals.map((p) => p.totalMarks).slice(-2), [45, 39]);
    assert.equal(result.target.termSource, 'rotation');
    const delta = result.predictions.find((p) => p.topic === 't-delta');
    assert.equal(delta.pAppear, 0);
    assert.equal(delta.expectedMarks, 0);
  });

  test('is deterministic for a seed and honours term', async () => {
    const run = runner();
    const a = await run({ minConfidence: 'medium', seed: 3, term: 'jan' });
    const b = await run({ minConfidence: 'medium', seed: 3, term: 'jan' });
    assert.deepEqual(a, b);
    assert.equal(a.target.term, 'jan');
    assert.equal(a.target.termSource, 'request');
  });

  test('targetTotal scales the share of paper; without it no total is assumed', async () => {
    const run = runner();
    const plain = await run({ minConfidence: 'low', seed: 7 });
    assert.equal(plain.target.totalMarks, null);
    assert.equal(plain.target.totalSource, 'unspecified');
    assert.ok(plain.predictions.every((p) => !('expectedMarksAtTarget' in p)));
    const service = createPredictionService({ runPrediction: run });
    const scaled = await service.getMad1Quiz1Prediction({ minConfidence: 'low', seed: 7, targetTotal: 40 });
    assert.equal(scaled.target.totalMarks, 40);
    for (const p of scaled.predictions) {
      assert.ok(Math.abs(p.expectedMarksAtTarget - p.expectedShareOfPaper * 40) < 0.01, p.topic);
      assert.equal(p.rangeAtTarget.approximate, true);
    }
    assert.equal(scaled.backtest.sameFoldsForAllMethods, true);
  });

  test('missing baseline directory → 503 PREDICTION_UNAVAILABLE', async () => {
    await assert.rejects(runner({ baselineDir: path.join(FIXTURE, 'missing') })({ minConfidence: 'low', seed: 7 }), {
      statusCode: 503,
      code: 'PREDICTION_UNAVAILABLE',
    });
  });

  test('timeout → 500 PREDICTION_FAILED', async () => {
    await assert.rejects(runner({ timeoutMs: 1 })({ minConfidence: 'low', seed: 7 }), {
      statusCode: 500,
      code: 'PREDICTION_FAILED',
    });
  });

  test('oversized output → 500 PREDICTION_FAILED', async () => {
    await assert.rejects(runner({ maxOutputBytes: 100 })({ minConfidence: 'low', seed: 7 }), {
      statusCode: 500,
      code: 'PREDICTION_FAILED',
    });
  });

  test('invalid option rejected by the script → 400', async () => {
    await assert.rejects(runner()({ minConfidence: 'bogus', seed: 7 }), { statusCode: 400, code: 'VALIDATION_ERROR' });
    await assert.rejects(runner()({ minConfidence: 'low', seed: 7, targetTotal: 0 }), { statusCode: 400, code: 'VALIDATION_ERROR' });
  });
});

test('nonexistent Python binary → 503 PREDICTION_UNAVAILABLE', async () => {
  const run = createPythonPredictionRunner({ pythonBin: 'no-such-python-xyz', scriptPath: SCRIPT, baselineDir: FIXTURE });
  await assert.rejects(run({ minConfidence: 'low', seed: 7 }), { statusCode: 503, code: 'PREDICTION_UNAVAILABLE' });
});
