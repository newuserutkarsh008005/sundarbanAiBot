/**
 * Human-review corrections for generated question-paper JSON.
 *
 * The corrections log is an append-only JSON Lines file. Each line is one immutable event:
 *   kind "correction": a proposed or approved change to one field of one question (or the paper)
 *   kind "review":     a later status decision (approved | rejected) on an earlier correction
 * Every line carries seq, prevHash and hash (sha256 over its canonical JSON without `hash`), forming a chain:
 * editing, deleting or reordering past lines is detected by verifyChain(). Lines are only ever appended.
 *
 * Applying corrections never modifies the original extracted JSON: it rebuilds from the original plus every effective
 * (approved, not superseded) correction and returns a new paper object that the caller writes as a NEW versioned file.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';

export const LOG_SCHEMA = 'pyq-corrections/1';
export const GENESIS = 'genesis';
const PLACEHOLDER = /\[\[FIGURE p\d{2}-i\d{2}\]\]/g;
const QUESTION_FIELDS = /^(stem|stem#L[1-9]\d*|options|options\.[A-Z]\.text|marks|type|topics|explanation|difficulty)$/;
const PAPER_FIELDS = /^paper\.(title|examDate|instructions|durationMinutes)$/;
const STATUSES = ['proposed', 'approved', 'rejected'];
// Triage labels record review progress only; they never approve, reject or apply anything.
export const TRIAGE = ['awaiting-final-confirmation', 'pending-visual-review', 'ready-for-approval'];

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}
export const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const hashEntry = (entry) => { const { hash, ...rest } = entry; return sha256(canonical(rest)); };

// ── log I/O ─────────────────────────────────────────────────────────────────────────────────────
export function readLog(path) {
  if (!fs.existsSync(path)) return [];
  return fs.readFileSync(path, 'utf8').split('\n').filter((l) => l.trim()).map((line, i) => {
    try { return JSON.parse(line); } catch { throw new Error(`corrections log line ${i + 1} is not valid JSON`); }
  });
}

export function verifyChain(entries) {
  const errors = [];
  let prev = GENESIS;
  entries.forEach((e, i) => {
    if (e.schema !== LOG_SCHEMA) errors.push(`line ${i + 1}: schema ${e.schema}`);
    if (e.seq !== i + 1) errors.push(`line ${i + 1}: seq ${e.seq} (expected ${i + 1})`);
    if (e.prevHash !== prev) errors.push(`line ${i + 1}: prevHash does not match the previous line (log edited or reordered)`);
    if (e.hash !== hashEntry(e)) errors.push(`line ${i + 1}: hash mismatch (line content was edited)`);
    prev = e.hash;
  });
  return { ok: errors.length === 0, errors, head: prev, count: entries.length };
}

/** Appends one event (never rewrites the file). Returns the stored entry. */
export function appendEntry(path, event, { now = () => new Date() } = {}) {
  const entries = readLog(path);
  const chain = verifyChain(entries);
  if (!chain.ok) throw new Error(`refusing to append: corrections log failed verification: ${chain.errors.join('; ')}`);
  validateEvent(event, entries);
  const entry = { schema: LOG_SCHEMA, seq: entries.length + 1, recordedAt: now().toISOString(), ...event, prevHash: chain.head };
  entry.hash = hashEntry(entry);
  fs.appendFileSync(path, `${JSON.stringify(entry)}\n`, { flag: 'a' });
  return entry;
}

function validateEvent(event, entries) {
  const corrections = entries.filter((e) => e.kind === 'correction');
  if (event.kind === 'correction') {
    for (const k of ['correctionId', 'paperId', 'target', 'reason', 'sourceRef', 'review', 'proposedBy', 'baseSha256']) {
      if (event[k] === undefined || event[k] === '') throw new Error(`correction is missing "${k}"`);
    }
    if (!('originalValue' in event) || !('correctedValue' in event)) throw new Error('correction needs originalValue and correctedValue');
    if (canonical(event.originalValue) === canonical(event.correctedValue)) throw new Error('correctedValue equals originalValue');
    if (corrections.some((c) => c.correctionId === event.correctionId)) throw new Error(`duplicate correctionId ${event.correctionId}`);
    const { question, field } = event.target;
    if (question === null ? !PAPER_FIELDS.test(field) : !QUESTION_FIELDS.test(field)) throw new Error(`unsupported target field "${field}"`);
    if (typeof event.sourceRef.page !== 'number') throw new Error('sourceRef.page (PDF page number) is required');
    checkStatus(event.review);
    if (event.supersedes && !corrections.some((c) => c.correctionId === event.supersedes && c.paperId === event.paperId)) {
      throw new Error(`supersedes unknown correction ${event.supersedes}`);
    }
  } else if (event.kind === 'review') {
    if (!corrections.some((c) => c.correctionId === event.correctionId)) throw new Error(`review refers to unknown correction ${event.correctionId}`);
    checkStatus({ status: event.status, by: event.by });
    if (event.status === 'proposed') throw new Error('a review event must approve or reject');
  } else if (event.kind === 'triage') {
    if (!corrections.some((c) => c.correctionId === event.correctionId)) throw new Error(`triage refers to unknown correction ${event.correctionId}`);
    if (!TRIAGE.includes(event.triage)) throw new Error(`triage must be one of ${TRIAGE.join('|')}`);
    if (!event.by) throw new Error('triage needs "by"');
  } else {
    throw new Error(`unknown event kind "${event.kind}"`);
  }
}

function checkStatus(review) {
  if (!STATUSES.includes(review.status)) throw new Error(`review status must be one of ${STATUSES.join('|')}`);
  if (review.status !== 'proposed') {
    if (!review.by) throw new Error('approving or rejecting needs a reviewer name');
    if (/^model\b/i.test(review.by)) throw new Error('only a human reviewer can approve or reject');
  }
}

// ── effective state ─────────────────────────────────────────────────────────────────────────────
/** Current status of every correction of a paper, after review events and supersession. */
export function correctionStates(entries, paperId) {
  const byId = new Map();
  for (const e of entries) {
    if (e.kind === 'correction' && e.paperId === paperId) byId.set(e.correctionId, { ...e, status: e.review.status, statusBy: e.review.by ?? null, supersededBy: null, triage: null });
    if (e.kind === 'triage' && byId.has(e.correctionId)) Object.assign(byId.get(e.correctionId), { triage: e.triage, triageBy: e.by, triageNote: e.note ?? null });
    if (e.kind === 'review' && byId.has(e.correctionId)) Object.assign(byId.get(e.correctionId), { status: e.status, statusBy: e.by });
  }
  for (const c of byId.values()) if (c.supersedes && byId.has(c.supersedes)) byId.get(c.supersedes).supersededBy = c.correctionId;
  return [...byId.values()];
}

export function effectiveCorrections(entries, paperId) {
  const live = correctionStates(entries, paperId).filter((c) => c.status === 'approved' && !c.supersededBy);
  const family = (f) => f.replace(/#L\d+$/, '').replace(/\.[A-Z]\.text$/, ''); // stem#L3 → stem, options.B.text → options
  const overlaps = (a, b) => a.target.question === b.target.question &&
    (a.target.field === b.target.field || (family(a.target.field) === family(b.target.field) && (a.target.field === family(a.target.field) || b.target.field === family(b.target.field))));
  live.forEach((a, i) => live.slice(i + 1).forEach((b) => {
    if (overlaps(a, b)) throw new Error(`conflicting approved corrections ${a.correctionId} and ${b.correctionId} on Q${a.target.question} ${a.target.field}/${b.target.field}; supersede one`);
  }));
  return live;
}

// ── targets ─────────────────────────────────────────────────────────────────────────────────────
export function findQuestion(paper, number) {
  for (const q of paper.questions) {
    if (q.number === number) return { question: q, parent: null };
    for (const sq of q.subQuestions ?? []) if (sq.number === number) return { question: sq, parent: q };
  }
  return null;
}

export function getValue(paper, target) {
  if (target.question === null) return paper.paper[target.field.slice('paper.'.length)];
  const found = findQuestion(paper, target.question);
  if (!found) throw new Error(`question ${target.question} not found`);
  const q = found.question;
  const f = target.field;
  const line = f.match(/^stem#L(\d+)$/);
  if (line) {
    const lines = q.stem.split('\n');
    const n = Number(line[1]);
    if (n > lines.length) throw new Error(`Q${target.question} stem has ${lines.length} lines, no line ${n}`);
    return lines[n - 1];
  }
  const opt = f.match(/^options\.([A-Z])\.text$/);
  if (opt) {
    const o = (q.options ?? []).find((x) => x.key === opt[1]);
    if (!o) throw new Error(`Q${target.question} has no option ${opt[1]}`);
    return o.text;
  }
  return q[f];
}

function setValue(paper, target, value) {
  if (target.question === null) { paper.paper[target.field.slice('paper.'.length)] = value; return; }
  const { question: q } = findQuestion(paper, target.question);
  const f = target.field;
  const line = f.match(/^stem#L(\d+)$/);
  if (line) { const lines = q.stem.split('\n'); lines[Number(line[1]) - 1] = value; q.stem = lines.join('\n'); return; }
  const opt = f.match(/^options\.([A-Z])\.text$/);
  if (opt) { q.options.find((x) => x.key === opt[1]).text = value; return; }
  q[f] = value;
}

const placeholders = (v) => new Set((JSON.stringify(v ?? '').match(PLACEHOLDER) ?? []));

// ── apply ───────────────────────────────────────────────────────────────────────────────────────
/**
 * Returns { paper, applied, derived } built from `original` (never mutated) plus `corrections` in log order.
 * Rules: originalValue must equal the original extracted value; figure placeholders may not be removed;
 * container marks are derived (never corrected directly) and recomputed from their parts; topic refs set by a
 * human correction must be MANUAL and exist in the catalog.
 */
export function applyCorrections(original, corrections, { originalSha256, catalogSlugs = null } = {}) {
  const paper = structuredClone(original);
  const applied = [];
  const derived = [];
  for (const c of corrections) {
    if (originalSha256 && c.baseSha256 !== originalSha256) throw new Error(`${c.correctionId}: recorded against a different original (sha256 ${c.baseSha256.slice(0, 12)}…)`);
    const before = getValue(original, c.target);
    if (canonical(before) !== canonical(c.originalValue)) throw new Error(`${c.correctionId}: originalValue no longer matches the extracted value of Q${c.target.question} ${c.target.field}`);
    const lost = [...placeholders(c.originalValue)].filter((p) => !placeholders(c.correctedValue).has(p));
    if (lost.length) throw new Error(`${c.correctionId}: would remove figure placeholder(s) ${lost.join(', ')}; placeholders must be preserved`);
    if (c.target.question !== null) {
      const { question } = findQuestion(paper, c.target.question);
      if (question.subQuestions && c.target.field === 'marks') throw new Error(`${c.correctionId}: container marks are derived from sub-questions; correct the sub-question marks instead`);
      if (c.target.field === 'topics') {
        for (const ref of c.correctedValue) {
          if (typeof ref !== 'object' || ref.source !== 'MANUAL') throw new Error(`${c.correctionId}: human topic corrections must be objects with source "MANUAL"`);
          if (catalogSlugs && !catalogSlugs.has(ref.slug)) throw new Error(`${c.correctionId}: topic "${ref.slug}" is not in the catalog`);
        }
      }
      setValue(paper, c.target, structuredClone(c.correctedValue));
      question.metadata = { ...(question.metadata ?? {}), corrections: [...(question.metadata?.corrections ?? []), c.correctionId] };
    } else {
      setValue(paper, c.target, structuredClone(c.correctedValue));
    }
    applied.push({ correctionId: c.correctionId, hash: c.hash, target: c.target });
  }
  // Container marks: always the sum of their parts (never double-counted in the total).
  for (const q of paper.questions) {
    if (!q.subQuestions) continue;
    const sum = Math.round(q.subQuestions.reduce((s, sq) => s + sq.marks, 0) * 100) / 100;
    if (sum !== q.marks) { derived.push({ question: q.number, field: 'marks', from: q.marks, to: sum, reason: 'container marks = sum of sub-question marks' }); q.marks = sum; }
  }
  return { paper, applied, derived };
}

/** Marks accounting: total counts top-level items once (a container stands in for its parts). */
export function marksAccounting(paper) {
  const topLevel = Math.round(paper.questions.reduce((s, q) => s + q.marks, 0) * 100) / 100;
  const leaves = Math.round(paper.questions.flatMap((q) => q.subQuestions ?? [q]).reduce((s, q) => s + q.marks, 0) * 100) / 100;
  const containersOk = paper.questions.filter((q) => q.subQuestions).every((q) => Math.abs(q.subQuestions.reduce((s, sq) => s + sq.marks, 0) - q.marks) < 0.005);
  return { topLevel, leaves, declared: paper.paper.totalMarks, containersOk, consistent: containersOk && Math.abs(topLevel - leaves) < 0.005 && Math.abs(topLevel - paper.paper.totalMarks) < 0.005 };
}

/** Next free version path: <dir>/<id>.v2.json, .v3.json, … (the original <id>.json is version 1). */
export function nextVersion(dir, paperId) {
  let n = 2;
  while (fs.existsSync(`${dir}/${paperId}.v${n}.json`)) n += 1;
  return { version: n, path: `${dir}/${paperId}.v${n}.json` };
}
