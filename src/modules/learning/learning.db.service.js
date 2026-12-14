import { createHash } from 'node:crypto';
import { AppError } from '../../utils/AppError.js';
import { uuidv7 } from '../../utils/uuidv7.js';
import { storeUnavailable, withStore } from '../common/db-availability.js';
import { analyseWeaknesses, buildPracticePlan, conceptQuestionBank, difficultyLevel, LEVEL_NAMES, resourceView, THRESHOLDS } from './learning.engine.js';
import { ANSWER_KEY_NOTICE, gradeSelection, publicQuestionView } from './question.content.js';

/**
 * Persistent, per-student learning service (PostgreSQL via Prisma).
 *
 * - The student id always comes from the authenticated session (never from a request body).
 * - Every query is scoped by studentId: another student's row is reported as 404, never returned.
 * - History (submissions, attempts, activity) is append-only; nothing here deletes a row.
 * - When the database is unreachable the caller gets 503; there is no in-memory fallback.
 * - Holdout (2026) questions are never used for practice or reassessment here.
 */

const STORE = 'LEARNING_STORE_UNAVAILABLE';
const TX = { timeout: 20_000, maxWait: 10_000 };
const WEAK = new Set(['foundation-gap', 'application-difficulty', 'weak-unclassified']);
const DIAGNOSTIC = 'diagnostic';
const DIAGNOSTIC_SIZE = 8;
export const NO_EXPLANATION =
  'No worked explanation is available in the source material. Use the mapped notes pages and lecture videos for this concept.';
const RESOURCE_NOTICE =
  'Resource links are PROPOSED (title-based inference from the course playlist and notes); they are not verified against lecture content.';

function num(d) {
  return d === null || d === undefined ? null : Number(d);
}
function round(x) {
  return x === null || x === undefined ? null : Math.round(x * 10000) / 10000;
}
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
export function requestHash(kind, targetId, responses) {
  const norm = [...responses]
    .map((r) => ({ q: r.questionId, s: r.selected ? [...r.selected].sort() : undefined, c: r.reportedCorrect }))
    .sort((a, b) => a.q.localeCompare(b.q));
  return createHash('sha256').update(canonical({ kind, targetId, norm })).digest('hex');
}
function isUniqueViolation(err) {
  return err?.code === 'P2002';
}
function notFound(what) {
  return new AppError(404, 'NOT_FOUND', `${what} not found`);
}

export function createStudentLearningService({ prisma, loadData, loadContent, now = () => new Date() }) {
  let data = null;
  let content = null;
  const getData = () => (data ??= loadData());
  const getContent = () => (content ??= loadContent());

  function db() {
    if (!prisma) throw storeUnavailable(STORE);
    return prisma;
  }
  const run = (fn) => withStore(STORE, fn);

  function snapshot() {
    return { baselineId: getData().baselineId, dataSnapshot: getContent().contentSnapshot };
  }

  function playlist() {
    const p = getData().resources?.playlist;
    return p ? { url: p.url, source: p.source } : null;
  }

  function resourcesFor(conceptId) {
    const res = getData().resources?.byConcept.get(conceptId);
    return res ? resourceView(res) : null;
  }

  function allowedResourceKeys(conceptId) {
    const res = getData().resources?.byConcept.get(conceptId);
    const keys = new Set(['playlist']);
    if (res?.notes) keys.add('notes');
    (res?.videos ?? []).forEach((v, i) => keys.add(`video:${v.playlistPosition ?? i}`));
    return keys;
  }

  function requireConcept(conceptId) {
    const c = getData().concepts.get(conceptId);
    if (!c) throw new AppError(404, 'UNKNOWN_CONCEPT', `Unknown concept id: ${conceptId}`);
    return c;
  }

  async function loadAttempts(client, studentId) {
    const rows = await client.studentAttempt.findMany({
      where: { studentId },
      orderBy: [{ recordedAt: 'asc' }, { id: 'asc' }],
      select: { questionKey: true, fraction: true, phase: true, recordedAt: true, submissionId: true },
    });
    return rows.map((r) => ({
      questionId: r.questionKey,
      fraction: num(r.fraction),
      phase: r.phase.toLowerCase(),
      recordedAt: r.recordedAt,
      submissionId: r.submissionId,
    }));
  }

  /** Recomputes the derived progress cache for the given concepts from all of this student's attempts. */
  async function refreshProgress(tx, studentId, conceptIds) {
    if (!conceptIds.size) return;
    const attempts = await loadAttempts(tx, studentId);
    const d = getData();
    const all = new Map(analyseWeaknesses(d, attempts).concepts.map((c) => [c.conceptId, c]));
    const prac = new Map(analyseWeaknesses(d, attempts, { phases: ['practice'] }).concepts.map((c) => [c.conceptId, c]));
    const reas = new Map(analyseWeaknesses(d, attempts, { phases: ['reassessment'] }).concepts.map((c) => [c.conceptId, c]));
    const lastAt = new Map();
    for (const a of attempts) {
      const q = d.questions.get(a.questionId);
      for (const e of q?.mapping?.entries ?? []) lastAt.set(e.conceptId, a.recordedAt);
    }
    const { dataSnapshot } = snapshot();
    for (const conceptKey of conceptIds) {
      const c = all.get(conceptKey);
      if (!c) continue;
      const values = {
        attemptCount: c.attempts,
        practiceAccuracy: prac.get(conceptKey)?.accuracy ?? null,
        reassessmentAccuracy: reas.get(conceptKey)?.accuracy ?? null,
        status: c.status,
        isWeak: WEAK.has(c.status),
        lastAttemptAt: lastAt.get(conceptKey) ?? null,
        dataSnapshot,
        computedAt: now(),
      };
      await tx.studentConceptProgress.upsert({
        where: { studentId_conceptKey: { studentId, conceptKey } },
        create: { studentId, conceptKey, ...values },
        update: values,
      });
    }
  }

  function conceptsTouched(questionIds) {
    const d = getData();
    const out = new Set();
    for (const id of questionIds) for (const e of d.questions.get(id)?.mapping?.entries ?? []) out.add(e.conceptId);
    return out;
  }

  function activity(tx, studentId, type, requestId, metadata = {}) {
    const at = now();
    return tx.studentActivity.create({
      data: { id: uuidv7(at.getTime()), studentId, type, requestId: requestId ?? null, metadata, occurredAt: at },
    });
  }

  function weaknessesFrom(attempts) {
    const d = getData();
    const { concepts, unmappedAttempts } = analyseWeaknesses(d, attempts);
    return {
      concepts: concepts.map((c) => ({ ...c, isWeak: WEAK.has(c.status) })),
      weak: concepts.filter((c) => WEAK.has(c.status)).map((c) => ({ ...c, resources: resourcesFor(c.conceptId) })),
      unmappedAttempts: unmappedAttempts.length,
    };
  }

  function reassessmentView(r, { withQuestions = false } = {}) {
    const d = getData();
    const c = d.concepts.get(r.conceptKey);
    const view = {
      id: r.id,
      conceptId: r.conceptKey,
      label: c?.label ?? r.conceptKey,
      status: r.status,
      questionCount: r.questionKeys.length,
      selectionRule: r.selectionRule,
      supersedesId: r.supersedesId,
      priorAccuracy: num(r.priorAccuracy),
      reassessmentAccuracy: num(r.reassessmentAccuracy),
      outcome: r.outcome,
      assignedAt: r.assignedAt,
      completedAt: r.completedAt,
      archivedAt: r.archivedAt,
    };
    if (withQuestions) {
      const items = getContent().items;
      view.questions = r.questionKeys.map((k) => (items.get(k) ? publicQuestionView(items.get(k)) : { questionId: k, missing: true }));
      view.answerKeyNotice = ANSWER_KEY_NOTICE;
    }
    return view;
  }

  /** Per-item results for a stored submission: keys are only ever shown after submission. */
  function itemResults(attemptRows) {
    const items = getContent().items;
    const d = getData();
    return attemptRows.map((a) => {
      const item = items.get(a.questionKey);
      const q = d.questions.get(a.questionKey);
      const response = a.response ?? {};
      return {
        questionId: a.questionKey,
        question: item ? publicQuestionView(item) : null,
        selected: response.selected ?? null,
        reportedCorrect: a.reportedCorrect,
        correct: num(a.fraction) === 1,
        fraction: num(a.fraction),
        awardedMarks: num(a.awardedMarks),
        maxMarks: num(a.maxMarks),
        grading: item?.autoGradable ? 'auto-unofficial-key' : 'self-reported',
        unofficialAnswerKeys: item?.autoGradable ? item.answerKeys : null,
        answerKeySource: item?.autoGradable ? item.answerKeySource ?? 'unofficial third-party key' : null,
        explanation: NO_EXPLANATION,
        concepts: (q?.mapping?.status === 'mapped' ? q.mapping.entries : []).map((e) => ({
          conceptId: e.conceptId,
          label: d.concepts.get(e.conceptId)?.label ?? e.conceptId,
          weight: e.weight,
          mappingReviewStatus: 'PROPOSED',
        })),
      };
    });
  }

  /**
   * Validates responses against an allowed key list and grades them.
   * MCQ/MSQ with an unofficial key are auto-graded; everything else is self-reported (correct / not).
   */
  function gradeResponses(allowedKeys, responses, { requireAll }) {
    const items = getContent().items;
    const allowed = new Set(allowedKeys);
    const seen = new Set();
    const problems = [];
    const graded = [];
    for (const r of responses) {
      if (!allowed.has(r.questionId)) {
        problems.push(`${r.questionId} is not part of this set`);
        continue;
      }
      if (seen.has(r.questionId)) {
        problems.push(`${r.questionId} answered more than once`);
        continue;
      }
      seen.add(r.questionId);
      const item = items.get(r.questionId);
      if (!item) {
        problems.push(`${r.questionId} has no content`);
        continue;
      }
      let fraction;
      let response;
      let reportedCorrect = null;
      if (item.autoGradable) {
        const optionKeys = new Set(item.options.map((o) => o.key));
        const selected = r.selected ?? [];
        if (!selected.length) {
          problems.push(`${r.questionId} needs at least one selected option`);
          continue;
        }
        if (new Set(selected).size !== selected.length || selected.some((k) => !optionKeys.has(k))) {
          problems.push(`${r.questionId} has an unknown or repeated option`);
          continue;
        }
        if (item.type === 'MCQ' && selected.length !== 1) {
          problems.push(`${r.questionId} is single-choice`);
          continue;
        }
        fraction = gradeSelection(item, selected).fraction;
        response = { selected: [...selected].sort() };
      } else {
        if (typeof r.reportedCorrect !== 'boolean') {
          problems.push(`${r.questionId} is self-graded: send reportedCorrect true/false`);
          continue;
        }
        reportedCorrect = r.reportedCorrect;
        fraction = r.reportedCorrect ? 1 : 0;
        response = { selfReported: true };
      }
      const marks = Number(item.marks);
      graded.push({ questionKey: r.questionId, fraction, awardedMarks: fraction * marks, maxMarks: marks, reportedCorrect, response });
    }
    if (requireAll) {
      const missing = allowedKeys.filter((k) => !seen.has(k));
      if (missing.length) problems.push(`missing answers for ${missing.join(', ')}`);
    }
    if (!graded.length && !problems.length) problems.push('no responses');
    if (problems.length) throw new AppError(400, 'INVALID_RESPONSES', 'The responses could not be accepted', { problems });
    return graded;
  }

  async function replayIfKnown(client, studentId, idempotencyKey, hash) {
    if (!idempotencyKey) return null;
    const prev = await client.studentAttemptSubmission.findUnique({
      where: { studentId_idempotencyKey: { studentId, idempotencyKey } },
      select: { id: true, requestHash: true, practiceSessionId: true, reassessmentId: true },
    });
    if (!prev) return null;
    if (prev.requestHash !== hash) {
      throw new AppError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different submission');
    }
    return prev;
  }

  async function lockStudent(tx, studentId, scope) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${scope}:${studentId}`}, 0))`;
  }

  async function createSessionItems(tx, sessionId, items) {
    await tx.practiceSessionItem.createMany({
      data: items.map((it, position) => ({
        id: uuidv7(),
        practiceSessionId: sessionId,
        position,
        questionKey: it.questionId,
        level: it.level,
      })),
    });
  }

  function diagnosticItems(attemptedIds) {
    const d = getData();
    const items = getContent().items;
    const conceptsByFreq = [...d.frequency.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id]) => id);
    const chosen = [];
    const used = new Set();
    for (const conceptId of conceptsByFreq) {
      if (chosen.length >= DIAGNOSTIC_SIZE) break;
      const pick = conceptQuestionBank(d, conceptId, { includeHoldout: false }).find(
        (x) => !attemptedIds.has(x.q.questionId) && !used.has(x.q.questionId) && items.get(x.q.questionId)?.autoGradable,
      );
      if (!pick) continue;
      used.add(pick.q.questionId);
      chosen.push({ questionId: pick.q.questionId, level: LEVEL_NAMES[pick.level] });
    }
    return chosen;
  }

  async function sessionView(client, studentId, sessionId) {
    const s = await client.practiceSession.findFirst({
      where: { id: sessionId, studentId },
      include: { items: { orderBy: { position: 'asc' } } },
    });
    if (!s) throw notFound('Practice session');
    const d = getData();
    const items = getContent().items;
    const questions = s.items
      .filter((it) => it.questionKey)
      .map((it) => {
        const item = items.get(it.questionKey);
        const q = d.questions.get(it.questionKey);
        return {
          position: it.position,
          level: it.level,
          source: 'PAST_PAPER',
          needsFigure: q?.figureDependent ?? false,
          ...(item ? publicQuestionView(item) : { questionId: it.questionKey, missing: true }),
        };
      });
    const isDiagnostic = s.conceptKey === DIAGNOSTIC;
    const view = {
      id: s.id,
      conceptId: isDiagnostic ? null : s.conceptKey,
      kind: isDiagnostic ? 'diagnostic' : 'concept',
      label: isDiagnostic ? 'Diagnostic: mixed high-frequency concepts' : d.concepts.get(s.conceptKey)?.label ?? s.conceptKey,
      status: s.status,
      diagnosisStatus: s.diagnosisStatus,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      questions,
      resources: isDiagnostic ? null : resourcesFor(s.conceptKey),
      playlist: playlist(),
      notices: {
        answerKey: ANSWER_KEY_NOTICE,
        resources: RESOURCE_NOTICE,
        mappings: 'Concept mappings are PROPOSED and unreviewed.',
      },
      result: null,
    };
    if (s.status === 'COMPLETED') {
      const sub = await client.studentAttemptSubmission.findFirst({
        where: { studentId, practiceSessionId: s.id },
        include: { attempts: { orderBy: { id: 'asc' } } },
      });
      if (sub) {
        const results = itemResults(sub.attempts);
        const correct = results.filter((r) => r.correct).length;
        view.result = {
          submissionId: sub.id,
          submittedAt: sub.submittedAt,
          correct,
          total: results.length,
          score: round(results.reduce((t, r) => t + r.awardedMarks, 0)),
          maxScore: round(results.reduce((t, r) => t + r.maxMarks, 0)),
          items: results,
        };
      }
    }
    return view;
  }

  async function priorAccuracy(client, studentId, conceptId) {
    const attempts = await loadAttempts(client, studentId);
    return analyseWeaknesses(getData(), attempts).concepts.find((c) => c.conceptId === conceptId)?.accuracy ?? null;
  }

  return {
    async dashboard(studentId) {
      return run(async () => {
        const p = db();
        const [attempts, open, pending, completedCount, lastSub] = await Promise.all([
          loadAttempts(p, studentId),
          p.practiceSession.findFirst({ where: { studentId, status: 'OPEN' }, orderBy: { startedAt: 'desc' } }),
          p.reassessment.findMany({ where: { studentId, status: 'PENDING' }, orderBy: { assignedAt: 'asc' } }),
          p.practiceSession.count({ where: { studentId, status: 'COMPLETED' } }),
          p.studentAttemptSubmission.findFirst({ where: { studentId }, orderBy: { submittedAt: 'desc' }, select: { submittedAt: true } }),
        ]);
        const w = weaknessesFrom(attempts);
        const graded = attempts.length;
        const correct = attempts.filter((a) => a.fraction === 1).length;
        let nextStep;
        if (open) nextStep = { action: 'resume-practice', sessionId: open.id, conceptId: open.conceptKey === DIAGNOSTIC ? null : open.conceptKey };
        else if (pending.length) nextStep = { action: 'take-reassessment', reassessmentId: pending[0].id, conceptId: pending[0].conceptKey };
        else if (w.weak.length) nextStep = { action: 'practice-weak-concept', conceptId: w.weak[0].conceptId, label: w.weak[0].label };
        else if (!graded) nextStep = { action: 'start-diagnostic' };
        else nextStep = { action: 'practice', note: 'No weak concept detected yet; practise a high-frequency concept or take another diagnostic.' };
        return {
          totals: {
            attempts: graded,
            correct,
            accuracy: graded ? round(correct / graded) : null,
            practiceSessionsCompleted: completedCount,
            conceptsSeen: w.concepts.length,
            weakConcepts: w.weak.length,
            pendingReassessments: pending.length,
            lastActivityAt: lastSub?.submittedAt ?? null,
          },
          topWeak: w.weak.slice(0, 5).map(({ resources, ...c }) => c),
          openSession: open ? { id: open.id, conceptId: open.conceptKey === DIAGNOSTIC ? null : open.conceptKey, startedAt: open.startedAt } : null,
          pendingReassessments: pending.map((r) => reassessmentView(r)),
          nextStep,
          baselineId: getData().baselineId,
        };
      });
    },

    async progress(studentId) {
      return run(async () => {
        const p = db();
        const [attempts, reassessments] = await Promise.all([
          loadAttempts(p, studentId),
          p.reassessment.findMany({ where: { studentId, status: { not: 'ARCHIVED' } } }),
        ]);
        const d = getData();
        const analysed = new Map(analyseWeaknesses(d, attempts).concepts.map((c) => [c.conceptId, c]));
        const rByConcept = new Map(reassessments.map((r) => [r.conceptKey, r]));
        const concepts = [...d.concepts.values()].map((c) => {
          const a = analysed.get(c.id);
          const r = rByConcept.get(c.id);
          return {
            conceptId: c.id,
            label: c.label,
            homeWeek: c.homeWeek ?? null,
            historicalPaperFrequency: round(d.frequency.get(c.id) ?? 0),
            status: a?.status ?? 'not-started',
            isWeak: a ? WEAK.has(a.status) : false,
            attempts: a?.attempts ?? 0,
            accuracy: a?.accuracy ?? null,
            foundationAccuracy: a?.foundationAccuracy ?? null,
            higherAccuracy: a?.higherAccuracy ?? null,
            weakEvidence: a?.weakEvidence ?? null,
            reassessment: r ? { id: r.id, status: r.status, outcome: r.outcome } : null,
          };
        });
        concepts.sort((x, y) => Number(y.isWeak) - Number(x.isWeak) || y.historicalPaperFrequency - x.historicalPaperFrequency || x.conceptId.localeCompare(y.conceptId));
        return { concepts, thresholds: THRESHOLDS, mappingReviewStatus: 'PROPOSED', baselineId: d.baselineId };
      });
    },

    async weaknesses(studentId) {
      return run(async () => {
        const attempts = await loadAttempts(db(), studentId);
        const w = weaknessesFrom(attempts);
        return { ...w, playlist: playlist(), resourceNotice: RESOURCE_NOTICE, thresholds: THRESHOLDS };
      });
    },

    async history(studentId, { limit = 50 } = {}) {
      return run(async () => {
        const p = db();
        const [subs, reassessments, sessions] = await Promise.all([
          p.studentAttemptSubmission.findMany({
            where: { studentId },
            orderBy: { submittedAt: 'desc' },
            take: limit,
            include: { attempts: { select: { fraction: true, awardedMarks: true, maxMarks: true } } },
          }),
          p.reassessment.findMany({ where: { studentId }, orderBy: { assignedAt: 'desc' }, take: limit }),
          p.practiceSession.findMany({ where: { studentId }, orderBy: { startedAt: 'desc' }, take: limit }),
        ]);
        const d = getData();
        return {
          submissions: subs.map((s) => ({
            id: s.id,
            phase: s.phase,
            practiceSessionId: s.practiceSessionId,
            reassessmentId: s.reassessmentId,
            submittedAt: s.submittedAt,
            items: s.attempts.length,
            correct: s.attempts.filter((a) => num(a.fraction) === 1).length,
            score: round(s.attempts.reduce((t, a) => t + num(a.awardedMarks), 0)),
            maxScore: round(s.attempts.reduce((t, a) => t + num(a.maxMarks), 0)),
          })),
          practiceSessions: sessions.map((s) => ({
            id: s.id,
            conceptId: s.conceptKey === DIAGNOSTIC ? null : s.conceptKey,
            label: s.conceptKey === DIAGNOSTIC ? 'Diagnostic' : d.concepts.get(s.conceptKey)?.label ?? s.conceptKey,
            status: s.status,
            startedAt: s.startedAt,
            endedAt: s.endedAt,
          })),
          reassessments: reassessments.map((r) => reassessmentView(r)),
        };
      });
    },

    async startPractice(studentId, { conceptId = null, ladderSize = 6 } = {}, { requestId } = {}) {
      return run(async () => {
        const p = db();
        if (conceptId) requireConcept(conceptId);
        const snap = snapshot();
        const sessionId = await p.$transaction(async (tx) => {
          await lockStudent(tx, studentId, 'practice');
          const attempts = await loadAttempts(tx, studentId);
          const open = await tx.practiceSession.findFirst({ where: { studentId, status: 'OPEN' } });
          const wanted = conceptId ?? null;
          if (open) {
            const openConcept = open.conceptKey === DIAGNOSTIC ? null : open.conceptKey;
            if (openConcept === wanted || (!wanted && open)) return open.id; // resume
            await tx.practiceSession.update({ where: { id: open.id }, data: { status: 'ABANDONED', endedAt: now() } });
          }
          const attemptedIds = new Set(attempts.map((a) => a.questionId));
          const d = getData();
          let target = wanted;
          let diagnosis = null;
          if (!target) {
            const weak = analyseWeaknesses(d, attempts).concepts.find((c) => WEAK.has(c.status));
            if (weak) {
              target = weak.conceptId;
              diagnosis = weak.status;
            }
          } else {
            diagnosis = analyseWeaknesses(d, attempts).concepts.find((c) => c.conceptId === target)?.status ?? null;
          }

          const at = now();
          let items;
          if (!target) {
            items = diagnosticItems(attemptedIds);
            if (!items.length) throw new AppError(409, 'NO_PRACTICE_ITEMS', 'No unattempted diagnostic question is left');
          } else {
            const existing = await tx.reassessment.findFirst({ where: { studentId, conceptKey: target, status: { not: 'ARCHIVED' } } });
            const plan = buildPracticePlan(d, target, {
              attemptedIds,
              status: diagnosis,
              ladderSize,
              includeHoldout: false,
              assignedReassessment: existing ? existing.questionKeys : null,
            });
            const contentItems = getContent().items;
            items = plan.ladder.filter((x) => contentItems.has(x.questionId)).map((x) => ({ questionId: x.questionId, level: x.difficultyName }));
            if (!items.length) {
              throw new AppError(409, 'NO_PRACTICE_ITEMS', 'No unattempted past-paper question is mapped to this concept; use the resources instead', {
                conceptId: target,
                resources: plan.resources,
              });
            }
            if (!existing && plan.reassessment.length) {
              try {
                await tx.reassessment.create({
                  data: {
                    id: uuidv7(at.getTime()),
                    studentId,
                    conceptKey: target,
                    questionKeys: plan.reassessment.map((x) => x.questionId),
                    includeHoldout: false,
                    selectionRule: 'ladder-v1',
                    ...snap,
                    assignedAt: at,
                  },
                });
                await activity(tx, studentId, 'REASSESSMENT_ASSIGNED', requestId, { conceptId: target, rule: 'ladder-v1' });
              } catch (err) {
                if (!isUniqueViolation(err)) throw err;
                throw new AppError(409, 'CONCURRENT_UPDATE', 'Another request changed this concept at the same time; retry');
              }
            }
          }
          const session = await tx.practiceSession.create({
            data: {
              id: uuidv7(at.getTime()),
              studentId,
              conceptKey: target ?? DIAGNOSTIC,
              status: 'OPEN',
              diagnosisStatus: diagnosis,
              ladderSize: items.length,
              includeHoldout: false,
              ...snap,
              startedAt: at,
            },
          });
          await createSessionItems(tx, session.id, items);
          await activity(tx, studentId, 'PRACTICE_STARTED', requestId, { practiceSessionId: session.id, conceptId: target ?? DIAGNOSTIC, items: items.length });
          return session.id;
        }, TX);
        return sessionView(p, studentId, sessionId);
      });
    },

    async getSession(studentId, sessionId) {
      return run(() => sessionView(db(), studentId, sessionId));
    },

    async submitSession(studentId, sessionId, { responses }, { idempotencyKey = null, requestId } = {}) {
      return run(async () => {
        const p = db();
        const hash = requestHash('practice', sessionId, responses);
        const prev = await replayIfKnown(p, studentId, idempotencyKey, hash);
        if (prev) {
          if (prev.practiceSessionId !== sessionId) throw new AppError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key belongs to another submission');
          return { ...(await sessionView(p, studentId, sessionId)), replayed: true };
        }
        const snap = snapshot();
        try {
          await p.$transaction(async (tx) => {
            const rows = await tx.$queryRaw`SELECT id, status::text AS status FROM practice_sessions WHERE id = ${sessionId}::uuid AND student_id = ${studentId}::uuid FOR UPDATE`;
            if (!rows.length) throw notFound('Practice session');
            if (rows[0].status !== 'OPEN') throw new AppError(409, 'SESSION_CLOSED', 'This practice session is already closed');
            const items = await tx.practiceSessionItem.findMany({ where: { practiceSessionId: sessionId }, orderBy: { position: 'asc' } });
            const keys = items.map((i) => i.questionKey).filter(Boolean);
            const graded = gradeResponses(keys, responses, { requireAll: false });
            const at = now();
            const sub = await tx.studentAttemptSubmission.create({
              data: {
                id: uuidv7(at.getTime()),
                studentId,
                idempotencyKey,
                requestHash: hash,
                phase: 'PRACTICE',
                practiceSessionId: sessionId,
                ...snap,
                submittedAt: at,
              },
            });
            await tx.studentAttempt.createMany({
              data: graded.map((g) => ({ id: uuidv7(at.getTime()), submissionId: sub.id, studentId, phase: 'PRACTICE', recordedAt: at, ...g })),
            });
            await tx.practiceSession.update({ where: { id: sessionId }, data: { status: 'COMPLETED', endedAt: at } });
            await refreshProgress(tx, studentId, conceptsTouched(graded.map((g) => g.questionKey)));
            await activity(tx, studentId, 'ATTEMPTS_SUBMITTED', requestId, { practiceSessionId: sessionId, items: graded.length, phase: 'PRACTICE' });
          }, TX);
        } catch (err) {
          if (isUniqueViolation(err) && idempotencyKey) {
            const again = await replayIfKnown(p, studentId, idempotencyKey, hash);
            if (again) return { ...(await sessionView(p, studentId, sessionId)), replayed: true };
          }
          throw err;
        }
        const view = await sessionView(p, studentId, sessionId);
        const attempts = await loadAttempts(p, studentId);
        return { ...view, weaknesses: weaknessesFrom(attempts).weak.slice(0, 5), replayed: false };
      });
    },

    async listReassessments(studentId) {
      return run(async () => {
        const rows = await db().reassessment.findMany({ where: { studentId }, orderBy: { assignedAt: 'desc' } });
        return { reassessments: rows.map((r) => reassessmentView(r)) };
      });
    },

    async getReassessment(studentId, id) {
      return run(async () => {
        const p = db();
        const r = await p.reassessment.findFirst({ where: { id, studentId } });
        if (!r) throw notFound('Reassessment');
        const view = reassessmentView(r, { withQuestions: r.status === 'PENDING' });
        if (r.status !== 'PENDING') {
          const sub = await p.studentAttemptSubmission.findFirst({ where: { studentId, reassessmentId: r.id }, include: { attempts: { orderBy: { id: 'asc' } } } });
          view.result = sub ? { submissionId: sub.id, submittedAt: sub.submittedAt, items: itemResults(sub.attempts) } : null;
        }
        view.resources = resourcesFor(r.conceptKey);
        return view;
      });
    },

    async submitReassessment(studentId, id, { responses }, { idempotencyKey = null, requestId } = {}) {
      return run(async () => {
        const p = db();
        const hash = requestHash('reassessment', id, responses);
        const prev = await replayIfKnown(p, studentId, idempotencyKey, hash);
        if (prev) {
          if (prev.reassessmentId !== id) throw new AppError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key belongs to another submission');
          return { ...(await this.getReassessment(studentId, id)), replayed: true };
        }
        const snap = snapshot();
        try {
          await p.$transaction(async (tx) => {
            const rows = await tx.$queryRaw`SELECT id, status::text AS status, concept_key AS "conceptKey", question_keys AS "questionKeys" FROM reassessments WHERE id = ${id}::uuid AND student_id = ${studentId}::uuid FOR UPDATE`;
            if (!rows.length) throw notFound('Reassessment');
            const r = rows[0];
            if (r.status !== 'PENDING') throw new AppError(409, 'REASSESSMENT_COMPLETED', 'This reassessment was already submitted');
            const graded = gradeResponses(r.questionKeys, responses, { requireAll: true });
            const prior = await priorAccuracy(tx, studentId, r.conceptKey);
            const at = now();
            const sub = await tx.studentAttemptSubmission.create({
              data: { id: uuidv7(at.getTime()), studentId, idempotencyKey, requestHash: hash, phase: 'REASSESSMENT', reassessmentId: id, ...snap, submittedAt: at },
            });
            // Attempts must be inserted while the reassessment is still PENDING (DB trigger).
            await tx.studentAttempt.createMany({
              data: graded.map((g) => ({ id: uuidv7(at.getTime()), submissionId: sub.id, studentId, phase: 'REASSESSMENT', recordedAt: at, ...g })),
            });
            const only = analyseWeaknesses(
              getData(),
              graded.map((g) => ({ questionId: g.questionKey, fraction: g.fraction })),
            ).concepts.find((c) => c.conceptId === r.conceptKey);
            const acc = only?.accuracy ?? round(graded.reduce((t, g) => t + g.fraction, 0) / graded.length);
            await tx.reassessment.update({
              where: { id },
              data: {
                status: 'COMPLETED',
                completedAt: at,
                priorAccuracy: prior,
                reassessmentAccuracy: acc,
                outcome: acc >= THRESHOLDS.strong ? 'PASSED' : 'NOT_YET',
              },
            });
            await refreshProgress(tx, studentId, conceptsTouched(graded.map((g) => g.questionKey)));
            await activity(tx, studentId, 'REASSESSMENT_SUBMITTED', requestId, { reassessmentId: id, conceptId: r.conceptKey, items: graded.length });
          }, TX);
        } catch (err) {
          if (isUniqueViolation(err) && idempotencyKey) {
            const again = await replayIfKnown(p, studentId, idempotencyKey, hash);
            if (again) return { ...(await this.getReassessment(studentId, id)), replayed: true };
          }
          if (isUniqueViolation(err)) throw new AppError(409, 'REASSESSMENT_COMPLETED', 'This reassessment was already submitted');
          throw err;
        }
        const view = await this.getReassessment(studentId, id);
        view.nextStep =
          view.outcome === 'PASSED'
            ? 'Passed. Keep practising other weak concepts; start a new reassessment later to confirm retention.'
            : 'Not yet. Review the mapped resources below, practise this concept again, then start a new reassessment.';
        return { ...view, replayed: false };
      });
    },

    async newReassessment(studentId, { conceptId }, { requestId } = {}) {
      return run(async () => {
        const p = db();
        requireConcept(conceptId);
        const snap = snapshot();
        let newId;
        try {
          newId = await p.$transaction(async (tx) => {
            await lockStudent(tx, studentId, `reassess:${conceptId}`);
            const current = await tx.reassessment.findFirst({ where: { studentId, conceptKey: conceptId, status: { not: 'ARCHIVED' } } });
            if (current?.status === 'PENDING') {
              throw new AppError(409, 'REASSESSMENT_PENDING', 'A reassessment for this concept is still pending; submit it first', { reassessmentId: current.id });
            }
            const last = current ?? (await tx.reassessment.findFirst({ where: { studentId, conceptKey: conceptId }, orderBy: { assignedAt: 'desc' } }));
            const attempts = await loadAttempts(tx, studentId);
            const d = getData();
            const contentItems = getContent().items;
            const plan = buildPracticePlan(d, conceptId, { attemptedIds: new Set(attempts.map((a) => a.questionId)), includeHoldout: false });
            let keys = plan.reassessment.map((x) => x.questionId).filter((k) => contentItems.has(k));
            let rule = 'ladder-v1';
            if (!keys.length) {
              const prevSet = new Set(last?.questionKeys ?? []);
              keys = conceptQuestionBank(d, conceptId, { includeHoldout: false })
                .filter((x) => !prevSet.has(x.q.questionId) && contentItems.has(x.q.questionId))
                .sort((a, b) => b.level - a.level || a.q.questionId.localeCompare(b.q.questionId))
                .slice(0, 2)
                .map((x) => x.q.questionId);
              rule = 'repeat-hardest-v1';
            }
            if (!keys.length) throw new AppError(409, 'NO_REASSESSMENT_AVAILABLE', 'Not enough past-paper questions are mapped to this concept for a new reassessment');
            const at = now();
            if (current) await tx.reassessment.update({ where: { id: current.id }, data: { status: 'ARCHIVED', archivedAt: at } });
            const supersedesId = current?.id ?? (last?.status === 'ARCHIVED' && !(await tx.reassessment.findFirst({ where: { supersedesId: last.id } })) ? last.id : null);
            const created = await tx.reassessment.create({
              data: { id: uuidv7(at.getTime()), studentId, conceptKey: conceptId, questionKeys: keys, includeHoldout: false, selectionRule: rule, supersedesId, ...snap, assignedAt: at },
            });
            await activity(tx, studentId, 'REASSESSMENT_ASSIGNED', requestId, { conceptId, rule, reassessmentId: created.id });
            return created.id;
          }, TX);
        } catch (err) {
          if (isUniqueViolation(err)) throw new AppError(409, 'CONCURRENT_UPDATE', 'Another request changed this reassessment at the same time; retry');
          throw err;
        }
        return this.getReassessment(studentId, newId);
      });
    },

    async recordResourceActivity(studentId, { conceptId, resourceKey, action }, { requestId } = {}) {
      return run(async () => {
        requireConcept(conceptId);
        if (!allowedResourceKeys(conceptId).has(resourceKey)) {
          throw new AppError(400, 'UNKNOWN_RESOURCE', 'That resource is not mapped to this concept');
        }
        const p = db();
        const at = now();
        await p.$transaction(async (tx) => {
          await tx.studentResourceActivity.create({ data: { id: uuidv7(at.getTime()), studentId, conceptKey: conceptId, resourceKey, action, occurredAt: at } });
          await activity(tx, studentId, 'RESOURCE_VIEWED', requestId, { conceptId, resourceKey, action });
        }, TX);
        return { recorded: true, conceptId, resourceKey, action, occurredAt: at };
      });
    },

    /** Exposed for tests: difficulty proxy used for item levels. */
    _difficultyLevel: difficultyLevel,
  };
}
