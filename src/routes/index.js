import { Router } from 'express';
import { createHealthRouter } from './health.routes.js';
import { createIngestionRouter } from '../modules/ingestion/ingestion.routes.js';
import { createPredictionRouter } from '../modules/prediction/prediction.routes.js';
import { createLearningRouter } from '../modules/learning/learning.routes.js';
import { createStudentLearningRouter } from '../modules/learning/learning.me.routes.js';
import { attachAuth, createAuthRouter } from '../modules/auth/index.js';

/**
 * Root router for /api/v1.
 * @param {{ checkDatabase: Function, ingestionService: object, ingestionApiKey?: string, predictionService?: object,
 *   learningService?: object, legacyLearnerRoutes?: boolean, authService?: object, allowedOrigins?: string[],
 *   studentLearningService?: object }} deps
 */
export function createApiRouter({
  checkDatabase,
  ingestionService,
  ingestionApiKey,
  predictionService,
  learningService,
  legacyLearnerRoutes = true,
  authService,
  allowedOrigins = [],
  studentLearningService,
}) {
  const router = Router();
  router.use('/health', createHealthRouter({ checkDatabase }));
  router.use('/ingestion', createIngestionRouter({ service: ingestionService, apiKey: ingestionApiKey }));
  if (predictionService) {
    router.use('/predictions', createPredictionRouter({ service: predictionService }));
  }
  if (authService) {
    // Session lookup only where it is needed (never on health / ingestion / predictions).
    const auth = attachAuth(authService);
    router.use('/auth', auth, createAuthRouter({ authService, allowedOrigins }));
    if (studentLearningService) {
      router.use('/learning/mad1/quiz-1/me', auth, createStudentLearningRouter({ service: studentLearningService, authService, allowedOrigins }));
    }
  }
  if (learningService) {
    router.use('/learning', createLearningRouter({ service: learningService, legacyLearnerRoutes }));
  }
  return router;
}
