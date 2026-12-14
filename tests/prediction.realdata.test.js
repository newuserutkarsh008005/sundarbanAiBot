// Read-only smoke test against the real frozen baseline (academic-data/, git-ignored).
// Skipped when the data or the Python stack is absent. Writes nothing; asserts the baseline files are unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = '';
process.env.INGESTION_API_KEY = '';

const { createPythonPredictionRunner } = await import('../src/modules/prediction/prediction.runner.js');
const { createPredictionService } = await import('../src/modules/prediction/prediction.service.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE = path.join(ROOT, 'academic-data/MAD1/QUIZ_1/baseline/v1');
const FILES = ['baseline.json', 'questions.jsonl', 'MANIFEST.json'];
const PYTHON = process.env.PYTHON_BIN || 'python3';
const hasPy = spawnSync(PYTHON, ['-I', '-c', 'import numpy, scipy, sklearn'], { stdio: 'ignore' }).status === 0;
const skip = !existsSync(path.join(BASELINE, 'baseline.json'))
  ? 'real frozen baseline not present'
  : !hasPy && `${PYTHON} with numpy/scipy/scikit-learn is not available`;

const hashes = () => FILES.map((f) => createHash('sha256').update(readFileSync(path.join(BASELINE, f))).digest('hex'));

test('real frozen baseline: 12 papers, variable totals, schema-valid, read-only', { skip }, async () => {
  const before = hashes();
  const service = createPredictionService({
    runPrediction: createPythonPredictionRunner({
      pythonBin: PYTHON,
      scriptPath: path.join(ROOT, 'scripts/pyq/predict/predictor.py'),
      baselineDir: BASELINE,
    }),
  });
  const r = await service.getMad1Quiz1Prediction({ minConfidence: 'low', seed: 7 });
  assert.equal(r.baseline.papers, 12);
  assert.deepEqual(
    r.baseline.paperTotals.map((p) => p.totalMarks),
    [...Array(10).fill(50), 45, 39],
  );
  assert.equal(r.backtest.testPapers, 9);
  assert.equal(r.backtest.sameFoldsForAllMethods, true);
  assert.equal(r.target.totalMarks, null);
  assert.deepEqual(hashes(), before);
});
