import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { AppError } from '../../utils/AppError.js';

/**
 * Read-only loader for the EXPERIMENTAL concept layer (MAD1 Quiz 1). Nothing here writes a file.
 *
 * Mirrors scripts/pyq/predict/concept_predictor.py `question_entries` exactly:
 *   - v2 keyword mappings (mapping.draft.jsonl); rows whose weekMappingSource is MANUAL are excluded
 *     (unapproved proposals); a week's weight is split evenly among its concepts, then renormalised;
 *   - batch proposals (mapping-batch-*.proposed.jsonl) override v2; mapped=false leaves a question unmapped;
 *   - unknown concept ids and batch weights that do not sum to 1 are errors.
 * Every mapping is PROPOSED (not reviewed). No question text is loaded or exposed: only ids, marks and types.
 */

export const TIERS = Object.freeze(['keyword', 'figure-ocr', 'stem-read', 'reviewed']);
const unavailable = (msg) => new AppError(503, 'LEARNING_DATA_UNAVAILABLE', msg);

export function questionId(paperId, number) {
  return `${paperId}#${number}`;
}

function readJson(file) {
  if (!existsSync(file)) throw unavailable('Concept-layer data is not available on this server');
  return JSON.parse(readFileSync(file, 'utf8'));
}

function readJsonl(file) {
  if (!existsSync(file)) throw unavailable('Concept-layer data is not available on this server');
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

function batchTier(row) {
  if (row.reviewStatus === 'APPROVED') return 'reviewed';
  return String(row.evidenceType ?? '').startsWith('figure') ? 'figure-ocr' : 'stem-read';
}

/**
 * Pure builder (testable without files).
 * @param {{ baseline: object, taxonomy: object, v2: object[], batches: object[], resources?: object }} raw
 */
export function buildLearningData({ baseline, taxonomy, v2, batches, resources = null }) {
  const concepts = new Map(taxonomy.concepts.map((c) => [c.id, c]));
  const alias = taxonomy.idAliases ?? {};
  const canon = (id) => {
    const cid = alias[id] ?? id;
    if (!concepts.has(cid)) {
      throw new AppError(500, 'LEARNING_DATA_INVALID', `Mapping references a concept not in the taxonomy: ${cid}`);
    }
    return cid;
  };

  const papers = new Map(baseline.papers.map((p) => [p.paperId, p]));
  const questions = new Map();
  for (const q of baseline.questions) {
    const id = questionId(q.paperId, q.number);
    if (questions.has(id)) throw new AppError(500, 'LEARNING_DATA_INVALID', `Duplicate question id ${id}`);
    const paper = papers.get(q.paperId);
    questions.set(id, {
      questionId: id,
      paperId: q.paperId,
      examDate: paper?.examDate ?? null,
      number: String(q.number),
      type: q.type,
      marks: Number(q.marks),
      holdout: Boolean(paper?.holdout),
      figureDependent: false,
      mapping: { status: 'unmapped', tier: null, entries: [], source: null, reason: 'no proposal' },
    });
  }

  for (const r of v2) {
    const q = questions.get(questionId(r.paperId, r.question));
    if (!q) continue;
    q.figureDependent = Boolean(r.imageDependent || r.stemTextMissing);
    if (String(r.weekMappingSource ?? '').startsWith('MANUAL')) {
      q.mapping = { status: 'excluded', tier: null, entries: [], source: 'v2', reason: 'unapproved MANUAL proposal' };
      continue;
    }
    let entries = [];
    for (const m of r.mappings ?? []) {
      const cs = m.concepts ?? [];
      for (const c of cs) entries.push({ conceptId: canon(c.id), week: Number(m.week), weight: Number(m.weight) / cs.length });
    }
    const s = entries.reduce((a, e) => a + e.weight, 0);
    if (entries.length && Math.abs(s - 1) > 1e-6) entries = entries.map((e) => ({ ...e, weight: e.weight / s }));
    q.mapping = entries.length
      ? { status: 'mapped', tier: 'keyword', entries, source: 'v2', reason: null }
      : { status: 'unmapped', tier: null, entries: [], source: 'v2', reason: 'no keyword match' };
  }

  for (const r of batches) {
    const q = questions.get(questionId(r.paperId, r.question));
    if (!q) continue;
    if ((r.figures ?? []).length || (r.groupFigures ?? []).length) q.figureDependent = true;
    if (!r.mapped) {
      q.mapping = { status: 'unmapped', tier: null, entries: [], source: 'batch', reason: r.unmappedReason ?? 'unclear' };
      continue;
    }
    const entries = r.entries.map((e) => ({ conceptId: canon(e.conceptId), week: Number(e.week), weight: Number(e.weight) }));
    if (Math.abs(entries.reduce((a, e) => a + e.weight, 0) - 1) > 1e-6) {
      throw new AppError(500, 'LEARNING_DATA_INVALID', `Batch weights do not sum to 1 for ${q.questionId}`);
    }
    q.mapping = { status: 'mapped', tier: batchTier(r), entries, source: 'batch', reason: null };
  }

  // Concept frequency over NON-holdout papers only (used to prioritise weaknesses; never sees 2026 holdout).
  const trainPapers = [...papers.values()].filter((p) => !p.holdout).map((p) => p.paperId);
  const seen = new Map();
  for (const q of questions.values()) {
    if (q.holdout || q.mapping.status !== 'mapped') continue;
    for (const e of q.mapping.entries) {
      if (!seen.has(e.conceptId)) seen.set(e.conceptId, new Set());
      seen.get(e.conceptId).add(q.paperId);
    }
  }
  const frequency = new Map([...concepts.keys()].map((id) => [id, trainPapers.length ? (seen.get(id)?.size ?? 0) / trainPapers.length : 0]));

  const resourceByConcept = new Map((resources?.concepts ?? []).map((r) => [r.conceptId, r]));
  return Object.freeze({
    baselineId: baseline.id,
    concepts,
    questions,
    frequency,
    resources: resources ? { playlist: resources.playlist, status: resources.status, byConcept: resourceByConcept } : null,
  });
}

/** Loads the files listed in `paths` (all read-only). */
export function loadLearningData(paths) {
  const batchFiles = existsSync(paths.mappingDir)
    ? readdirSync(paths.mappingDir)
        .filter((f) => /^mapping-batch-\d+\.proposed\.jsonl$/.test(f))
        .sort()
        .map((f) => path.join(paths.mappingDir, f))
    : [];
  return buildLearningData({
    baseline: readJson(path.join(paths.baselineDir, 'baseline.json')),
    taxonomy: readJson(path.join(paths.mappingDir, 'taxonomy.v3.draft.json')),
    v2: readJsonl(path.join(paths.mappingDir, 'mapping.draft.jsonl')),
    batches: batchFiles.flatMap(readJsonl),
    resources: existsSync(path.join(paths.mappingDir, 'resources.v1.proposed.json'))
      ? readJson(path.join(paths.mappingDir, 'resources.v1.proposed.json'))
      : null,
  });
}
