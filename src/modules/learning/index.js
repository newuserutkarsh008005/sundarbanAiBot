import path from 'node:path';
import { config } from '../../config/env.js';
import { getPrisma } from '../../config/database.js';
import { createConceptPredictionRunner } from './concept.runner.js';
import { loadLearningData } from './learning.data.js';
import { createLearningService } from './learning.service.js';
import { createStudentLearningService } from './learning.db.service.js';
import { loadQuestionContent } from './question.content.js';

const MAPPING_DIR = () => path.join(config.projectRoot, 'academic-data/MAD1/QUIZ_1/concept-map-draft');

export function defaultLearningService() {
  return createLearningService({
    loadData: () => loadLearningData({ baselineDir: config.predictionBaselineDir, mappingDir: MAPPING_DIR() }),
    runConceptPrediction: createConceptPredictionRunner({
      pythonBin: config.pythonBin,
      scriptPath: path.join(config.projectRoot, 'scripts/pyq/predict/concept_predictor.py'),
    }),
  });
}

/** Persistent per-student service. Data files load lazily; with no database every call is 503. */
export function defaultStudentLearningService() {
  return createStudentLearningService({
    prisma: getPrisma(),
    loadData: () => loadLearningData({ baselineDir: config.predictionBaselineDir, mappingDir: MAPPING_DIR() }),
    loadContent: () => loadQuestionContent({ baselineDir: config.predictionBaselineDir }),
  });
}
