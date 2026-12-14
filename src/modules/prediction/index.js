import path from 'node:path';
import { config } from '../../config/env.js';
import { createPythonPredictionRunner } from './prediction.runner.js';
import { createPredictionService } from './prediction.service.js';

/** Default wiring: the Python predictor on the configured frozen baseline. */
export function defaultPredictionService() {
  return createPredictionService({
    runPrediction: createPythonPredictionRunner({
      pythonBin: config.pythonBin,
      scriptPath: path.join(config.projectRoot, 'scripts/pyq/predict/predictor.py'),
      baselineDir: config.predictionBaselineDir,
    }),
  });
}
