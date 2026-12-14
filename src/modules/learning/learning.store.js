import { randomUUID } from 'node:crypto';
import { AppError } from '../../utils/AppError.js';

/**
 * In-memory learner state (process lifetime only; no database). Learners are opaque ids chosen by the
 * client and must not carry personal information. Oldest learner is evicted at capacity.
 */
export function createLearnerStore({ maxLearners = 1000, maxAttemptsPerLearner = 2000, maxGeneratedPerLearner = 200 } = {}) {
  const learners = new Map();

  function get(learnerId, { create = false } = {}) {
    let s = learners.get(learnerId);
    if (!s && create) {
      if (learners.size >= maxLearners) learners.delete(learners.keys().next().value);
      s = { attempts: [], reassessments: new Map(), reassessmentHistory: [], generated: [] };
      learners.set(learnerId, s);
    }
    return s ?? null;
  }

  return {
    get,
    addAttempts(learnerId, attempts) {
      const s = get(learnerId, { create: true });
      if (s.attempts.length + attempts.length > maxAttemptsPerLearner) {
        throw new AppError(409, 'LIMIT_EXCEEDED', `At most ${maxAttemptsPerLearner} attempts are kept per learner`);
      }
      s.attempts.push(...attempts);
      return s;
    },
    /**
     * Records a reassessment assignment. Never overwrites: a pending assignment is always kept, and a
     * completed one is replaced only when replaceCompleted is set (explicit lifecycle action); the
     * completed assignment is then kept in reassessmentHistory.
     */
    assignReassessment(learnerId, conceptId, questionIds, { includeHoldout = false, replaceCompleted = false } = {}) {
      const s = get(learnerId, { create: true });
      const existing = s.reassessments.get(conceptId);
      if (existing && !existing.completed) {
        throw new AppError(409, 'REASSESSMENT_PENDING', 'A reassessment for this concept is still pending; submit it first', {
          reassessmentId: existing.id,
          assigned: existing.questionIds,
        });
      }
      if (existing && !replaceCompleted) return existing;
      if (existing) s.reassessmentHistory.push(existing);
      const assignment = {
        id: `rea-${randomUUID()}`,
        conceptId,
        questionIds: [...questionIds],
        includeHoldout,
        assignedAt: new Date().toISOString(),
        completed: false,
        completedAt: null,
      };
      s.reassessments.set(conceptId, assignment);
      return assignment;
    },
    addGenerated(learnerId, item) {
      const s = get(learnerId, { create: true });
      if (s.generated.length >= maxGeneratedPerLearner) {
        throw new AppError(409, 'LIMIT_EXCEEDED', `At most ${maxGeneratedPerLearner} generated items are kept per learner`);
      }
      s.generated.push(item);
    },
    size: () => learners.size,
  };
}
