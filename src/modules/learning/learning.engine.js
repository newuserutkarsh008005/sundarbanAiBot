import { AppError } from '../../utils/AppError.js';

/**
 * Pure practice / diagnosis logic over the read-only concept layer. No I/O, no randomness.
 *
 * Difficulty is a PROXY from marks and question type (not a measured difficulty):
 *   1 foundation  — MCQ worth <= 2.5 marks
 *   3 application — worth >= 4 marks, or an MSQ/NAT worth >= 3 marks
 *   2 core        — everything else
 * All concept mappings are PROPOSED; keyword-tier evidence is flagged as weak.
 */

export const LEVEL_NAMES = Object.freeze({ 1: 'foundation', 2: 'core', 3: 'application' });
export const THRESHOLDS = Object.freeze({ strong: 0.75, weak: 0.6, minAttempts: 2, minConceptWeight: 0.25 });
export const AI_ITEM_LABEL = 'AI-generated practice item';
export const AUTHORED_ITEM_LABEL = 'Human-authored practice item';
const ITEM_LABELS = Object.freeze({ AI_GENERATED: AI_ITEM_LABEL, AUTHORED: AUTHORED_ITEM_LABEL });

/** Display label for a non-past-paper item, derived only from its stored provenance (source). */
export function generatedItemLabel(source) {
  const label = ITEM_LABELS[source];
  if (!label) throw new AppError(500, 'UNKNOWN_PROVENANCE', `No label for item provenance ${source}`);
  return label;
}
const EMAIL_LIKE = /\S+@\S+/;

export function difficultyLevel(q) {
  if (q.type === 'MCQ' && q.marks <= 2.5) return 1;
  if (q.marks >= 4 || ((q.type === 'MSQ' || q.type === 'NAT') && q.marks >= 3)) return 3;
  return 2;
}

/** Resolves a submitted attempt against the question bank. Unknown ids / impossible scores → 400. */
export function resolveAttempt(data, a) {
  const q = data.questions.get(a.questionId);
  if (!q) throw new AppError(400, 'UNKNOWN_QUESTION', `Unknown question id: ${a.questionId}`);
  let fraction;
  if (a.awardedMarks !== undefined) {
    if (a.awardedMarks > q.marks + 1e-9) {
      throw new AppError(400, 'VALIDATION_ERROR', `awardedMarks exceeds the question's ${q.marks} marks for ${q.questionId}`);
    }
    fraction = a.awardedMarks / q.marks;
  } else {
    fraction = a.correct ? 1 : 0;
  }
  return { questionId: q.questionId, fraction, awardedMarks: fraction * q.marks, marks: q.marks };
}

function mean(xs) {
  const w = xs.reduce((s, x) => s + x.w, 0);
  return w > 0 ? xs.reduce((s, x) => s + x.w * x.f, 0) / w : null;
}

/**
 * Per-concept diagnosis from recorded attempts.
 * @param {object} data   loaded learning data
 * @param {Array<{questionId:string, fraction:number, phase?:string}>} attempts
 */
export function analyseWeaknesses(data, attempts, { phases = null } = {}) {
  const per = new Map();
  const unmapped = [];
  for (const a of attempts) {
    if (phases && !phases.includes(a.phase)) continue;
    const q = data.questions.get(a.questionId);
    if (!q || q.mapping.status !== 'mapped') {
      unmapped.push({ questionId: a.questionId, reason: q ? q.mapping.reason ?? q.mapping.status : 'unknown question' });
      continue;
    }
    const level = difficultyLevel(q);
    for (const e of q.mapping.entries) {
      if (!per.has(e.conceptId)) per.set(e.conceptId, { obs: [], tiers: new Set(), questions: new Set() });
      const p = per.get(e.conceptId);
      p.obs.push({ w: e.weight, f: a.fraction, level });
      p.tiers.add(q.mapping.tier);
      p.questions.add(q.questionId);
    }
  }

  const concepts = [];
  for (const [conceptId, p] of per) {
    const c = data.concepts.get(conceptId);
    const accuracy = mean(p.obs);
    const foundation = p.obs.filter((o) => o.level === 1);
    const higher = p.obs.filter((o) => o.level > 1);
    const foundationAccuracy = mean(foundation);
    const higherAccuracy = mean(higher);
    const attemptsCount = p.obs.length;
    let status;
    let rationale;
    if (attemptsCount < THRESHOLDS.minAttempts) {
      status = 'insufficient-evidence';
      rationale = `fewer than ${THRESHOLDS.minAttempts} attempts touch this concept`;
    } else if (accuracy >= THRESHOLDS.strong) {
      status = 'strong';
      rationale = `weighted accuracy >= ${THRESHOLDS.strong}`;
    } else if (foundationAccuracy !== null && foundationAccuracy < THRESHOLDS.weak) {
      status = 'foundation-gap';
      rationale = `low accuracy on foundation-level (low-mark MCQ) items`;
    } else if (foundationAccuracy !== null && higherAccuracy !== null && higherAccuracy < THRESHOLDS.weak) {
      status = 'application-difficulty';
      rationale = 'foundation-level items are fine, but higher-mark / MSQ / NAT items are not';
    } else if (accuracy < THRESHOLDS.weak) {
      status = 'weak-unclassified';
      rationale = 'low accuracy, but no foundation-level attempts to separate a gap from application difficulty';
    } else {
      status = 'developing';
      rationale = `weighted accuracy between ${THRESHOLDS.weak} and ${THRESHOLDS.strong}`;
    }
    const frequency = data.frequency.get(conceptId) ?? 0;
    const tiers = [...p.tiers];
    concepts.push({
      conceptId,
      label: c.label,
      labelSource: 'project-created label (taxonomy v3)',
      homeWeek: c.homeWeek,
      status,
      rationale,
      attempts: attemptsCount,
      distinctQuestions: p.questions.size,
      accuracy: round(accuracy),
      foundationAccuracy: round(foundationAccuracy),
      higherAccuracy: round(higherAccuracy),
      historicalPaperFrequency: round(frequency),
      priority: round(accuracy === null ? 0 : (1 - accuracy) * (0.5 + 0.5 * frequency)),
      evidenceTiers: tiers,
      weakEvidence: tiers.every((t) => t === 'keyword'),
      reviewStatus: 'PROPOSED',
    });
  }
  const weakSet = new Set(['foundation-gap', 'application-difficulty', 'weak-unclassified']);
  concepts.sort((a, b) => Number(weakSet.has(b.status)) - Number(weakSet.has(a.status)) || b.priority - a.priority || a.conceptId.localeCompare(b.conceptId));
  return { concepts, unmappedAttempts: unmapped };
}

function round(x) {
  return x === null || x === undefined ? null : Math.round(x * 10000) / 10000;
}

function itemView(q, conceptId, level) {
  const e = q.mapping.entries.find((x) => x.conceptId === conceptId);
  return {
    questionId: q.questionId,
    source: 'PAST_PAPER',
    paperId: q.paperId,
    examDate: q.examDate,
    questionNumber: q.number,
    type: q.type,
    marks: q.marks,
    difficultyLevel: level,
    difficultyName: LEVEL_NAMES[level],
    conceptWeight: round(e.weight),
    mappingTier: q.mapping.tier,
    mappingReviewStatus: 'PROPOSED',
    needsFigure: q.figureDependent,
  };
}

/** Past-paper questions mapped to a concept (weight >= minConceptWeight), easiest first. */
export function conceptQuestionBank(data, conceptId, { includeHoldout = false } = {}) {
  const out = [];
  for (const q of data.questions.values()) {
    if (q.mapping.status !== 'mapped' || (q.holdout && !includeHoldout)) continue;
    const e = q.mapping.entries.find((x) => x.conceptId === conceptId);
    if (!e || e.weight < THRESHOLDS.minConceptWeight) continue;
    out.push({ q, level: difficultyLevel(q), weight: e.weight });
  }
  out.sort(
    (a, b) =>
      a.level - b.level || b.weight - a.weight || String(a.q.examDate).localeCompare(String(b.q.examDate)) || a.q.questionId.localeCompare(b.q.questionId),
  );
  return out;
}

/**
 * Builds a practice plan for one concept: an easiest-first ladder of unattempted past-paper questions,
 * a held-back reassessment set, and grounded specs for unfamiliar variations (not generated here).
 * assignedReassessment: question ids of an existing assignment. When given, no new set is chosen: the
 * plan shows exactly those questions and keeps them out of the ladder.
 */
export function buildPracticePlan(
  data,
  conceptId,
  { attemptedIds, status = null, ladderSize = 6, reassessSize = 2, includeHoldout = false, assignedReassessment = null },
) {
  const concept = data.concepts.get(conceptId);
  if (!concept) throw new AppError(404, 'UNKNOWN_CONCEPT', `Unknown concept id: ${conceptId}`);
  const startLevel = status === 'application-difficulty' ? 2 : 1;
  const bank = conceptQuestionBank(data, conceptId, { includeHoldout }).filter((x) => !attemptedIds.has(x.q.questionId));

  // Reassessment: held back from the ladder; prefer the hardest, most recent unattempted items.
  const byHardRecent = [...bank].sort(
    (a, b) => b.level - a.level || String(b.q.examDate).localeCompare(String(a.q.examDate)) || a.q.questionId.localeCompare(b.q.questionId),
  );
  const minBankForReassess = reassessSize + 1;
  let reassess;
  if (assignedReassessment) {
    // Look the assigned questions up as they were assigned (they may be attempted already, or opted-in holdout).
    const all = new Map(conceptQuestionBank(data, conceptId, { includeHoldout: true }).map((x) => [x.q.questionId, x]));
    reassess = assignedReassessment.map((id) => all.get(id)).filter(Boolean);
  } else {
    reassess = bank.length >= minBankForReassess ? byHardRecent.slice(0, reassessSize) : [];
  }
  const reserved = new Set([...reassess.map((x) => x.q.questionId), ...(assignedReassessment ?? [])]);
  let ladder = bank.filter((x) => !reserved.has(x.q.questionId) && x.level >= startLevel);
  if (ladder.length < ladderSize) {
    // not enough at/above the start level: fill from below rather than return a short plan
    ladder = ladder.concat(bank.filter((x) => !reserved.has(x.q.questionId) && x.level < startLevel));
    ladder.sort((a, b) => a.level - b.level || b.weight - a.weight);
  }
  ladder = ladder.slice(0, ladderSize);

  const res = data.resources?.byConcept.get(conceptId) ?? null;
  const warnings = [];
  if (!bank.length) warnings.push('No unattempted past-paper question is mapped to this concept; use the resources and variation specs.');
  if (!assignedReassessment && !reassess.length && bank.length) warnings.push('Too few unattempted questions to hold back a reassessment set.');
  if (ladder.some((x) => x.q.mapping.tier === 'keyword')) warnings.push('Some ladder items rely on keyword-level (weak) proposed mappings.');

  return {
    conceptId,
    label: concept.label,
    labelSource: 'project-created label (taxonomy v3)',
    diagnosedStatus: status,
    startLevel,
    ladder: ladder.map((x) => itemView(x.q, conceptId, x.level)),
    reassessment: reassess.map((x) => itemView(x.q, conceptId, x.level)),
    unfamiliarVariations: {
      status: 'NOT_GENERATED',
      note: 'This server has no question generator. Variations must be written from the grounding below, labelled AI_GENERATED or AUTHORED, and pass POST .../generated-items validation before use. They are never past-paper questions.',
      grounding: {
        conceptId,
        label: concept.label,
        notesFile: res?.notes?.file ?? null,
        notesPages: concept.notesPages ?? [],
        notesPagesSource: res?.notes?.pagesSource ?? 'taxonomy v3 (inferred)',
        resourceTitles: (res?.videos ?? []).map((v) => v.title),
      },
    },
    resources: res ? resourceView(res) : null,
    questionTextNotice: 'Question text is not served. Open your own copy of the paper at the given paper and question number.',
    warnings,
  };
}

export function resourceView(res) {
  return {
    conceptId: res.conceptId,
    label: res.label,
    labelSource: res.labelSource,
    homeWeek: res.homeWeek,
    notes: res.notes,
    videos: res.videos,
    flags: res.flags,
    reviewStatus: res.reviewStatus,
  };
}

/** Validates a generated / authored practice item. Returns the stored, labelled form or throws 400. */
export function validateGeneratedItem(data, item) {
  const problems = [];
  const concept = data.concepts.get(item.conceptId);
  if (!concept) problems.push(`unknown conceptId ${item.conceptId}`);
  const ids = item.options.map((o) => o.id);
  const texts = item.options.map((o) => o.text.trim().toLowerCase());
  if (new Set(ids).size !== ids.length) problems.push('option ids must be unique');
  if (new Set(texts).size !== texts.length) problems.push('option texts must be unique');
  if (new Set(item.answer).size !== item.answer.length) problems.push('answer ids must be unique');
  for (const a of item.answer) if (!ids.includes(a)) problems.push(`answer ${a} is not an option id`);
  if (item.type === 'MCQ' && item.answer.length !== 1) problems.push('an MCQ needs exactly one answer');
  if (concept) {
    const pages = new Set(concept.notesPages ?? []);
    const bad = item.grounding.notesPages.filter((p) => !pages.has(p));
    if (bad.length) problems.push(`grounding pages ${bad.join(',')} are outside this concept's notes pages`);
    const titles = new Set((data.resources?.byConcept.get(item.conceptId)?.videos ?? []).map((v) => v.title));
    const badT = (item.grounding.resourceTitles ?? []).filter((t) => !titles.has(t));
    if (badT.length) problems.push('grounding resourceTitles must be titles mapped to this concept');
  }
  const allText = [item.stem, item.explanation ?? '', ...item.options.map((o) => o.text)].join('\n');
  if (EMAIL_LIKE.test(allText)) problems.push('item text must not contain email-like strings');
  if (problems.length) throw new AppError(400, 'INVALID_GENERATED_ITEM', 'The practice item failed validation', { problems });
  return {
    ...item,
    label: generatedItemLabel(item.source),
    isPastPaperQuestion: false,
    reviewStatus: 'UNREVIEWED',
  };
}
