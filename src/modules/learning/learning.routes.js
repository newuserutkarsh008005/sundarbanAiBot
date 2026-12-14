import { Router } from 'express';
import {
  attemptsBodySchema,
  conceptParamsSchema,
  conceptPredictionQuerySchema,
  generatedBodySchema,
  learnerParamsSchema,
  newReassessmentBodySchema,
  practiceQuerySchema,
  reassessmentBodySchema,
} from './learning.schema.js';

/**
 * /api/v1/learning/mad1/quiz-1 — EXPERIMENTAL concept layer. No database: learner state is in memory.
 *   GET  /concept-predictions[?targetTotal&minTier&seed]
 *   GET  /concepts
 *   GET  /concepts/:conceptId/resources
 *   POST /learners/:learnerId/attempts            { attempts: [{ questionId, awardedMarks | correct }] }
 *   GET  /learners/:learnerId/weaknesses
 *   GET  /learners/:learnerId/practice[?conceptId&ladderSize&includeHoldout]
 *   POST /learners/:learnerId/reassessment        { conceptId, attempts }
 *   POST /learners/:learnerId/reassessment/new    { conceptId, includeHoldout? }  (explicit; refused while one is pending)
 *   GET  /learners/:learnerId/progress
 *   POST /learners/:learnerId/generated-items     { item }
 *   GET  /learners/:learnerId/generated-items
 */
export function createLearningRouter({ service, legacyLearnerRoutes = true }) {
  const router = Router();
  const base = '/mad1/quiz-1';
  const lid = (req) => learnerParamsSchema.parse(req.params).learnerId;

  router.get(`${base}/concept-predictions`, async (req, res) => {
    res.json(await service.getConceptPredictions(conceptPredictionQuerySchema.parse(req.query)));
  });
  router.get(`${base}/concepts`, (req, res) => res.json(service.listConcepts()));
  router.get(`${base}/concepts/:conceptId/resources`, (req, res) => {
    res.json(service.getResources(conceptParamsSchema.parse(req.params).conceptId));
  });
  // Unauthenticated, in-memory learner routes: tests and explicit local dev only (LEARNING_ANONYMOUS_DEV=true).
  // Real students use the authenticated, database-backed /me routes.
  if (!legacyLearnerRoutes) return router;
  router.post(`${base}/learners/:learnerId/attempts`, (req, res) => {
    const id = lid(req);
    res.status(201).json(service.submitAttempts(id, attemptsBodySchema.parse(req.body).attempts));
  });
  router.get(`${base}/learners/:learnerId/weaknesses`, (req, res) => res.json(service.getWeaknesses(lid(req))));
  router.get(`${base}/learners/:learnerId/practice`, (req, res) => {
    const id = lid(req);
    res.json(service.getPractice(id, practiceQuerySchema.parse(req.query)));
  });
  router.post(`${base}/learners/:learnerId/reassessment`, (req, res) => {
    const id = lid(req);
    res.json(service.submitReassessment(id, reassessmentBodySchema.parse(req.body)));
  });
  router.post(`${base}/learners/:learnerId/reassessment/new`, (req, res) => {
    const id = lid(req);
    res.status(201).json(service.startNewReassessment(id, newReassessmentBodySchema.parse(req.body)));
  });
  router.get(`${base}/learners/:learnerId/progress`, (req, res) => res.json(service.getProgress(lid(req))));
  router.post(`${base}/learners/:learnerId/generated-items`, (req, res) => {
    const id = lid(req);
    res.status(201).json(service.addGeneratedItem(id, generatedBodySchema.parse(req.body).item));
  });
  router.get(`${base}/learners/:learnerId/generated-items`, (req, res) => res.json(service.listGeneratedItems(lid(req))));
  return router;
}
