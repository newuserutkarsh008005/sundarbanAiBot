import { Router } from 'express';
import { z } from 'zod';
import { noStore, requireCsrf, requirePasswordCurrent, requireSameOrigin, requireStudent } from '../auth/auth.middleware.js';

/**
 * Authenticated, per-student learning routes: /api/v1/learning/mad1/quiz-1/me/...
 *
 * The student is always taken from the session (req.auth.student.id). No route accepts a
 * student id, learner id or email from the request. Mutations require a same-origin request
 * and the session's CSRF token.
 */

const conceptId = z.string().regex(/^c\.[a-z0-9.-]{1,80}$/, 'malformed concept id');
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'malformed id');
const questionId = z.string().min(3).max(128);
const response = z
  .object({
    questionId,
    selected: z.array(z.string().min(1).max(8)).min(1).max(12).optional(),
    reportedCorrect: z.boolean().optional(),
  })
  .strict();

const idParams = z.object({ id: uuid });
const practiceBody = z
  .object({ conceptId: conceptId.optional(), ladderSize: z.number().int().min(2).max(12).optional() })
  .strict();
const submitBody = z.object({ responses: z.array(response).min(1).max(40) }).strict();
const newReassessmentBody = z.object({ conceptId }).strict();
const resourceBody = z
  .object({
    conceptId,
    resourceKey: z.string().regex(/^(playlist|notes|video:\d{1,4})$/, 'malformed resource key'),
    action: z.enum(['VIEWED', 'OPENED_EXTERNAL', 'MARKED_DONE']),
  })
  .strict();
const idempotencyKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,64}$/, 'Idempotency-Key must be 8-64 of [A-Za-z0-9_-]')
  .optional();

export function createStudentLearningRouter({ service, authService, allowedOrigins }) {
  const router = Router();
  router.use(noStore, requireStudent, requirePasswordCurrent);
  const mutate = [requireSameOrigin(allowedOrigins), requireCsrf(authService)];

  const sid = (req) => req.auth.student.id;
  const ctx = (req) => ({ requestId: req.id, idempotencyKey: idempotencyKey.parse(req.get('Idempotency-Key') ?? undefined) ?? null });

  router.get('/dashboard', async (req, res) => res.json(await service.dashboard(sid(req))));
  router.get('/progress', async (req, res) => res.json(await service.progress(sid(req))));
  router.get('/weaknesses', async (req, res) => res.json(await service.weaknesses(sid(req))));
  router.get('/history', async (req, res) => res.json(await service.history(sid(req))));

  router.post('/practice', ...mutate, async (req, res) => {
    const body = practiceBody.parse(req.body ?? {});
    res.status(201).json(await service.startPractice(sid(req), body, ctx(req)));
  });
  router.get('/practice/:id', async (req, res) => {
    const { id } = idParams.parse(req.params);
    res.json(await service.getSession(sid(req), id));
  });
  router.post('/practice/:id/submit', ...mutate, async (req, res) => {
    const { id } = idParams.parse(req.params);
    const body = submitBody.parse(req.body ?? {});
    res.json(await service.submitSession(sid(req), id, body, ctx(req)));
  });

  router.get('/reassessments', async (req, res) => res.json(await service.listReassessments(sid(req))));
  router.post('/reassessments/new', ...mutate, async (req, res) => {
    const body = newReassessmentBody.parse(req.body ?? {});
    res.status(201).json(await service.newReassessment(sid(req), body, ctx(req)));
  });
  router.get('/reassessments/:id', async (req, res) => {
    const { id } = idParams.parse(req.params);
    res.json(await service.getReassessment(sid(req), id));
  });
  router.post('/reassessments/:id/submit', ...mutate, async (req, res) => {
    const { id } = idParams.parse(req.params);
    const body = submitBody.parse(req.body ?? {});
    res.json(await service.submitReassessment(sid(req), id, body, ctx(req)));
  });

  router.post('/resources/activity', ...mutate, async (req, res) => {
    const body = resourceBody.parse(req.body ?? {});
    res.status(201).json(await service.recordResourceActivity(sid(req), body, ctx(req)));
  });

  return router;
}
