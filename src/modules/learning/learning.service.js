import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../utils/logger.js';
import {
  analyseWeaknesses,
  buildPracticePlan,
  generatedItemLabel,
  resolveAttempt,
  resourceView,
  THRESHOLDS,
  validateGeneratedItem,
} from './learning.engine.js';
import { createLearnerStore } from './learning.store.js';

const EXPERIMENTAL_NOTE =
  'EXPERIMENTAL concept layer. Concept labels are project-created and every mapping is PROPOSED (not reviewed). ' +
  'The production week-level forecast remains /api/v1/predictions/mad1/quiz-1 (recency EWMA champion); in a chronological ' +
  'backtest the concept model was worse at week level, so use concept output for study guidance only.';

const conceptOutputSchema = z
  .object({
    status: z.string(),
    subjectCode: z.literal('MAD1'),
    method: z.object({ holdoutExcludedFromTraining: z.literal(true), trainingPapers: z.array(z.string()) }).passthrough(),
    coverage: z.object({ questions: z.number(), mapped: z.number(), unmapped: z.number() }).passthrough(),
    concepts: z.array(
      z
        .object({
          conceptId: z.string(),
          pAppear: z.number().min(0).max(1),
          expectedMarks: z.number().min(0),
          weakEvidence: z.boolean(),
          reviewStatus: z.string(),
          range: z.object({ approximate: z.literal(true) }).passthrough(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

/**
 * @param {{ loadData: () => object, runConceptPrediction: Function, store?: object, maxCacheEntries?: number }} deps
 *   loadData is called lazily (first request) and its result is reused; a failed load is retried next time.
 */
export function createLearningService({ loadData, runConceptPrediction, store = createLearnerStore(), maxCacheEntries = 32 }) {
  let data = null;
  const cache = new Map();
  const getData = () => (data ??= loadData());

  const learner = (id) => store.get(id) ?? { attempts: [], reassessments: new Map(), reassessmentHistory: [], generated: [] };
  const assignmentView = (a) =>
    a && {
      reassessmentId: a.id,
      status: a.completed ? 'completed' : 'pending',
      questionIds: [...a.questionIds],
      includeHoldout: a.includeHoldout,
      assignedAt: a.assignedAt,
      completedAt: a.completedAt,
      note: a.completed
        ? 'Completed. Practice requests never replace it; start a new one explicitly with POST .../reassessment/new.'
        : 'Pending. Practice requests keep this assignment unchanged until it is submitted.',
    };
  // Items are labelled from their stored provenance on every response, never from client input.
  const itemView = (item) => ({ ...item, label: generatedItemLabel(item.source) });
  const requireConcept = (d, conceptId) => {
    const c = d.concepts.get(conceptId);
    if (!c) throw new AppError(404, 'UNKNOWN_CONCEPT', `Unknown concept id: ${conceptId}`);
    return c;
  };

  function recordAttempts(learnerId, attempts, phase) {
    const d = getData();
    const resolved = attempts.map((a) => ({ ...resolveAttempt(d, a), phase, recordedAt: new Date().toISOString() }));
    store.addAttempts(learnerId, resolved);
    return resolved;
  }

  return {
    async getConceptPredictions(options) {
      const key = JSON.stringify([options.targetTotal ?? null, options.minTier, options.seed]);
      if (!cache.has(key)) {
        const pending = Promise.resolve()
          .then(() => runConceptPrediction(options))
          .then((raw) => {
            const parsed = conceptOutputSchema.safeParse(raw);
            if (!parsed.success) {
              logger.error('Concept prediction output failed validation', { issues: parsed.error.issues.slice(0, 5).map((i) => i.path.join('.')) });
              throw new AppError(500, 'PREDICTION_FAILED', 'The concept prediction could not be computed');
            }
            return Object.freeze({ experimental: true, note: EXPERIMENTAL_NOTE, ...parsed.data });
          });
        if (cache.size >= maxCacheEntries) cache.delete(cache.keys().next().value);
        cache.set(key, pending);
        pending.catch(() => cache.delete(key));
      }
      return cache.get(key);
    },

    listConcepts() {
      const d = getData();
      return {
        experimental: true,
        labelSource: 'project-created labels (taxonomy v3); not official course terminology',
        concepts: [...d.concepts.values()].map((c) => ({
          conceptId: c.id,
          label: c.label,
          termType: c.termType,
          homeWeek: c.homeWeek,
          historicalPaperFrequency: Math.round((d.frequency.get(c.id) ?? 0) * 10000) / 10000,
          reviewStatus: c.reviewStatus,
          hasResources: Boolean(d.resources?.byConcept.has(c.id)),
        })),
      };
    },

    getResources(conceptId) {
      const d = getData();
      requireConcept(d, conceptId);
      if (!d.resources) throw new AppError(503, 'LEARNING_DATA_UNAVAILABLE', 'Resource mappings are not available on this server');
      const r = d.resources.byConcept.get(conceptId);
      if (!r) throw new AppError(404, 'NO_RESOURCES', `No resource mapping for ${conceptId}`);
      return {
        status: d.resources.status,
        playlist: { url: d.resources.playlist.url, note: 'Lecture numbers and timestamps are not given: they are not verified.' },
        ...resourceView(r),
      };
    },

    submitAttempts(learnerId, attempts, { phase = 'practice' } = {}) {
      const d = getData();
      const resolved = recordAttempts(learnerId, attempts, phase);
      const unmapped = resolved.filter((a) => d.questions.get(a.questionId).mapping.status !== 'mapped').map((a) => a.questionId);
      return { learnerId, recorded: resolved.length, unmappedQuestionIds: unmapped, totalAttempts: learner(learnerId).attempts.length };
    },

    getWeaknesses(learnerId) {
      const d = getData();
      const s = learner(learnerId);
      return {
        learnerId,
        experimental: true,
        thresholds: THRESHOLDS,
        method:
          'Per-concept weighted accuracy (question score x proposed concept weight). Difficulty levels are a proxy from marks and type. ' +
          'foundation-gap = low accuracy on foundation-level items; application-difficulty = foundation items fine, higher-level items not.',
        attemptsConsidered: s.attempts.length,
        ...analyseWeaknesses(d, s.attempts),
      };
    },

    getPractice(learnerId, { conceptId, ladderSize, includeHoldout }) {
      const d = getData();
      const s = learner(learnerId);
      const diagnosis = analyseWeaknesses(d, s.attempts).concepts;
      let targets;
      if (conceptId) {
        requireConcept(d, conceptId);
        targets = [conceptId];
      } else {
        targets = diagnosis.filter((c) => ['foundation-gap', 'application-difficulty', 'weak-unclassified'].includes(c.status)).slice(0, 3).map((c) => c.conceptId);
        if (!targets.length) {
          return {
            learnerId,
            plans: [],
            message: s.attempts.length
              ? 'No weak concept with enough evidence yet. Pass conceptId to practise a specific concept.'
              : 'No attempts recorded yet. Submit attempts first, or pass conceptId.',
          };
        }
      }
      const attemptedIds = new Set(s.attempts.map((a) => a.questionId));
      const plans = targets.map((cid) => {
        const status = diagnosis.find((c) => c.conceptId === cid)?.status ?? null;
        // An existing assignment (pending or completed) is reused as is: practice never creates a replacement.
        const existing = s.reassessments.get(cid) ?? null;
        const plan = buildPracticePlan(d, cid, { attemptedIds, status, ladderSize, includeHoldout, assignedReassessment: existing?.questionIds ?? null });
        let assignment = existing;
        if (!existing && plan.reassessment.length) {
          assignment = store.assignReassessment(learnerId, cid, plan.reassessment.map((q) => q.questionId), { includeHoldout });
        }
        return { ...plan, reassessmentAssignment: assignmentView(assignment) ?? null };
      });
      return { learnerId, experimental: true, plans };
    },

    submitReassessment(learnerId, { conceptId, attempts }) {
      const d = getData();
      requireConcept(d, conceptId);
      const s = store.get(learnerId);
      const assigned = s?.reassessments.get(conceptId);
      if (!assigned) throw new AppError(409, 'NO_REASSESSMENT', 'No reassessment has been assigned for this concept; request practice first');
      if (assigned.completed) {
        throw new AppError(409, 'REASSESSMENT_COMPLETED', 'This reassessment is already completed; start a new one with POST .../reassessment/new', {
          reassessmentId: assigned.id,
        });
      }
      const allowed = new Set(assigned.questionIds);
      const stray = attempts.filter((a) => !allowed.has(a.questionId)).map((a) => a.questionId);
      if (stray.length) throw new AppError(400, 'REASSESSMENT_MISMATCH', 'Attempts must be for the assigned reassessment questions', { stray, assigned: assigned.questionIds });

      const before = analyseWeaknesses(d, s.attempts).concepts.find((c) => c.conceptId === conceptId) ?? null;
      recordAttempts(learnerId, attempts, 'reassessment');
      assigned.completed = true;
      assigned.completedAt = new Date().toISOString();
      const only = analyseWeaknesses(d, s.attempts.filter((a) => allowed.has(a.questionId) && a.phase === 'reassessment')).concepts.find((c) => c.conceptId === conceptId);
      const reassessAccuracy = only?.accuracy ?? null;
      const passed = reassessAccuracy !== null && reassessAccuracy >= THRESHOLDS.strong;
      return {
        learnerId,
        conceptId,
        reassessmentId: assigned.id,
        priorAccuracy: before?.accuracy ?? null,
        reassessmentAccuracy: reassessAccuracy,
        outcome: passed ? 'passed' : 'not-yet',
        nextStep: passed
          ? 'Try unfamiliar variations (see unfamiliarVariations in the practice plan); they must be validated and are not past-paper questions.'
          : 'Review the mapped resources and practise, then start a new reassessment with POST .../reassessment/new.',
      };
    },

    /** Explicit lifecycle action: replaces a completed assignment (kept in history) or creates a first one. */
    startNewReassessment(learnerId, { conceptId, includeHoldout }) {
      const d = getData();
      requireConcept(d, conceptId);
      const s = learner(learnerId);
      const existing = s.reassessments.get(conceptId) ?? null;
      if (existing && !existing.completed) {
        throw new AppError(409, 'REASSESSMENT_PENDING', 'A reassessment for this concept is still pending; submit it first', {
          reassessmentId: existing.id,
          assigned: existing.questionIds,
        });
      }
      const attemptedIds = new Set(s.attempts.map((a) => a.questionId));
      const plan = buildPracticePlan(d, conceptId, { attemptedIds, includeHoldout });
      if (!plan.reassessment.length) {
        throw new AppError(409, 'NO_REASSESSMENT_AVAILABLE', 'Too few unattempted questions are mapped to this concept to assign a new reassessment');
      }
      const assignment = store.assignReassessment(learnerId, conceptId, plan.reassessment.map((q) => q.questionId), {
        includeHoldout,
        replaceCompleted: true,
      });
      return {
        learnerId,
        conceptId,
        reassessment: plan.reassessment,
        reassessmentAssignment: assignmentView(assignment),
        previousReassessment: assignmentView(existing) ?? null,
      };
    },

    getProgress(learnerId) {
      const d = getData();
      const s = learner(learnerId);
      const practice = new Map(analyseWeaknesses(d, s.attempts, { phases: ['practice'] }).concepts.map((c) => [c.conceptId, c]));
      const reassess = new Map(analyseWeaknesses(d, s.attempts, { phases: ['reassessment'] }).concepts.map((c) => [c.conceptId, c]));
      const current = analyseWeaknesses(d, s.attempts).concepts;
      return {
        learnerId,
        experimental: true,
        totals: { attempts: s.attempts.length, generatedItems: s.generated.length, reassessmentsAssigned: s.reassessments.size, reassessmentsArchived: s.reassessmentHistory.length },
        concepts: current.map((c) => ({
          conceptId: c.conceptId,
          label: c.label,
          currentStatus: c.status,
          practiceAccuracy: practice.get(c.conceptId)?.accuracy ?? null,
          reassessmentAccuracy: reassess.get(c.conceptId)?.accuracy ?? null,
          reassessment: s.reassessments.get(c.conceptId)
            ? { assigned: true, completed: s.reassessments.get(c.conceptId).completed }
            : { assigned: false, completed: false },
          weakEvidence: c.weakEvidence,
        })),
      };
    },

    addGeneratedItem(learnerId, item) {
      const d = getData();
      const stored = { id: `gen-${randomUUID()}`, ...validateGeneratedItem(d, item), createdAt: new Date().toISOString() };
      store.addGenerated(learnerId, stored);
      return itemView(stored);
    },

    listGeneratedItems(learnerId) {
      const s = learner(learnerId);
      return { learnerId, label: 'AI-generated / authored items: kept separate from past-paper questions', items: s.generated.map(itemView) };
    },
  };
}
