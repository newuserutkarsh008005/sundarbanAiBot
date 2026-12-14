import { Router } from 'express';
import { createPredictionController } from './prediction.controller.js';

/**
 * /api/v1/predictions — read-only, computed from a frozen baseline; no database access.
 *   GET /mad1/quiz-1[?term=jan|may|sep&minConfidence=low|medium|high&seed=7]
 */
export function createPredictionRouter({ service }) {
  const router = Router();
  const controller = createPredictionController(service);
  router.get('/mad1/quiz-1', controller.getMad1Quiz1);
  return router;
}
