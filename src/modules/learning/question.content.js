import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { AppError } from '../../utils/AppError.js';

/**
 * Read-only question content for practice screens.
 *
 * Source: the frozen baseline questions.jsonl (approved corrections are already reflected there;
 * proposed corrections are NOT applied). Figure tokens are replaced by the machine OCR text recorded
 * in the paper JSON the baseline was frozen from, labelled as unverified. Figure images are never served.
 *
 * Answer keys are third-party, unofficial and unverified. They are used to grade MCQ/MSQ and are
 * always labelled as such. NAT questions and questions without a key are self-reported.
 */

export const ANSWER_KEY_NOTICE =
  'Graded against an unofficial, unverified third-party answer key (not an official IITM key). If you believe the key is wrong, trust your course material.';
export const FIGURE_NOTICE = 'machine-read from a figure in the paper, unverified';
export const MISSING_FIGURE = '[figure not available here: see the original paper]';

const FIGURE_TOKEN = /\[\[FIGURE ([a-z0-9-]+)\]\]/gi;
const EMAIL_LIKE = /[^\s@<>()[\]]+@[^\s@<>()[\]]+\.[a-z]{2,}/gi;

function stripEmails(text) {
  return String(text ?? '').replace(EMAIL_LIKE, '[redacted]');
}

function readJsonl(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

/**
 * Converts text with figure tokens into display segments: {kind:'text'|'figure', ...}.
 * figures: Map(ref → {ocrText, ocrStatus}).
 */
export function toSegments(text, figures) {
  const out = [];
  const src = String(text ?? '');
  let last = 0;
  for (const m of src.matchAll(FIGURE_TOKEN)) {
    if (m.index > last) out.push({ kind: 'text', text: stripEmails(src.slice(last, m.index)) });
    const f = figures.get(m[1]);
    if (f && typeof f.ocrText === 'string' && f.ocrText.trim()) {
      out.push({ kind: 'figure', ref: m[1], text: stripEmails(f.ocrText), notice: FIGURE_NOTICE });
    } else {
      out.push({ kind: 'figure', ref: m[1], text: null, notice: MISSING_FIGURE });
    }
    last = m.index + m[0].length;
  }
  if (last < src.length) out.push({ kind: 'text', text: stripEmails(src.slice(last)) });
  return out.filter((s) => s.kind === 'figure' || s.text.trim() !== '');
}

/** Exact-set grading for MCQ/MSQ against a key. Returns null when the item cannot be auto-graded. */
export function gradeSelection(item, selected) {
  if (!item.autoGradable) return null;
  const keys = new Set(item.answerKeys);
  const sel = new Set(selected);
  const correct = keys.size === sel.size && [...keys].every((k) => sel.has(k));
  return { correct, fraction: correct ? 1 : 0 };
}

export function buildQuestionContent({ baseline, questionsRows, paperJson, baselineDir }) {
  const papers = new Map(baseline.papers.map((p) => [p.paperId, p]));
  const figuresByPaper = new Map();
  const answerMetaByPaper = new Map();
  for (const [paperId, doc] of paperJson) {
    const figs = new Map();
    const ans = new Map();
    for (const q of doc.questions ?? []) {
      for (const f of q.metadata?.source?.figures ?? []) if (f?.ref) figs.set(f.ref, f);
      const tpa = q.metadata?.thirdPartyAnswer;
      if (tpa) ans.set(String(q.number), tpa);
    }
    figuresByPaper.set(paperId, figs);
    answerMetaByPaper.set(paperId, ans);
  }

  const items = new Map();
  for (const r of questionsRows) {
    const id = `${r.paperId}#${r.number}`;
    if (items.has(id)) throw new AppError(500, 'LEARNING_DATA_INVALID', `Duplicate question id ${id}`);
    const figs = figuresByPaper.get(r.paperId) ?? new Map();
    const meta = answerMetaByPaper.get(r.paperId)?.get(String(r.number)) ?? null;
    const keys = Array.isArray(r.thirdPartyAnswer) ? r.thirdPartyAnswer.map(String) : [];
    const options = (r.options ?? []).map((o) => ({ key: String(o.key), segments: toSegments(o.text, figs) }));
    const optionKeys = new Set(options.map((o) => o.key));
    const autoGradable =
      (r.type === 'MCQ' || r.type === 'MSQ') && keys.length > 0 && keys.every((k) => optionKeys.has(k)) && (r.type !== 'MCQ' || keys.length === 1);
    items.set(id, Object.freeze({
      questionId: id,
      paperId: r.paperId,
      examDate: r.examDate ?? papers.get(r.paperId)?.examDate ?? null,
      number: String(r.number),
      type: r.type,
      marks: Number(r.marks),
      holdout: Boolean(r.holdout),
      groupStem: r.groupStem ? toSegments(r.groupStem, figs) : null,
      stem: toSegments(r.stem, figs),
      textComplete: Boolean(r.textComplete),
      stemTextMissing: Boolean(r.stemTextMissing),
      options,
      autoGradable,
      answerKeys: autoGradable ? keys : [],
      answerKeySource: autoGradable
        ? {
            status: meta?.status ?? 'unofficial-unverified',
            authoritative: false,
            name: meta?.source?.name ?? 'third-party answer key',
          }
        : null,
    }));
  }

  const snapshot = createHash('sha256');
  snapshot.update(baseline.id ?? '');
  for (const r of questionsRows) snapshot.update(JSON.stringify(r));
  return Object.freeze({ baselineId: baseline.id, baselineDir, items, contentSnapshot: snapshot.digest('hex') });
}

/** Loads the baseline questions and the figure OCR from the exact source files the baseline was frozen from. */
export function loadQuestionContent({ baselineDir, quizRoot = path.resolve(baselineDir, '..', '..') }) {
  const baseline = JSON.parse(readFileSync(path.join(baselineDir, 'baseline.json'), 'utf8'));
  const questionsRows = readJsonl(path.join(baselineDir, 'questions.jsonl'));
  const paperJson = new Map();
  for (const p of baseline.papers) {
    if (!p.sourceFile) continue;
    const file = path.resolve(quizRoot, p.sourceFile);
    if (!file.startsWith(path.resolve(quizRoot) + path.sep)) continue;
    paperJson.set(p.paperId, JSON.parse(readFileSync(file, 'utf8')));
  }
  return buildQuestionContent({ baseline, questionsRows, paperJson, baselineDir });
}

/** Student-facing view: never includes answer keys. */
export function publicQuestionView(item) {
  return {
    questionId: item.questionId,
    paperId: item.paperId,
    examDate: item.examDate,
    number: item.number,
    type: item.type,
    marks: item.marks,
    groupStem: item.groupStem,
    stem: item.stem,
    options: item.options,
    textComplete: item.textComplete,
    grading: item.autoGradable ? 'auto-unofficial-key' : 'self-reported',
  };
}
