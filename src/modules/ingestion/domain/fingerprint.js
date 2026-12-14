import { createHash } from 'node:crypto';
import { fingerprintText, hundredthsToDecimal } from './normalize.js';

/**
 * Fingerprints (documented in docs/data-rules.md):
 *
 *  questions.content_hash — "same question?": type + stem + option texts (sorted).
 *    Excludes answers and marks, so a question repeated in another year with
 *    different marks, shuffled options or a newly added key still matches.
 *
 *  question_papers.content_fingerprint — "same paper?": section structure
 *    (question count + requiredAttempts) and, for every question in order:
 *    depth, content_hash, marks, negative marks and the answer (option keys
 *    replaced by option texts). Excludes identity fields, titles, labels,
 *    numbering, explanations, difficulty, topics and metadata.
 */

export const FINGERPRINT_VERSION = 'v1';

/** JSON with recursively sorted keys; undefined object values are dropped. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item ?? null)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const versioned = (payload) => `${FINGERPRINT_VERSION}:${sha256(canonicalJson(payload))}`;

/** Applies fingerprintText to every string inside arbitrary JSON. */
function deepFingerprintText(value) {
  if (typeof value === 'string') return fingerprintText(value);
  if (Array.isArray(value)) return value.map(deepFingerprintText);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, deepFingerprintText(inner)]));
  }
  return value;
}

const sortedTexts = (list) => list.map((entry) => fingerprintText(entry.text)).sort();
const compareCanonical = (a, b) => (canonicalJson(a) < canonicalJson(b) ? -1 : canonicalJson(a) > canonicalJson(b) ? 1 : 0);

function optionsForHash(node) {
  if (!node.options) return null;
  if (node.type === 'MCQ' || node.type === 'MSQ') return sortedTexts(node.options);
  if (node.type === 'MATCH') return { l: sortedTexts(node.options.left), r: sortedTexts(node.options.right) };
  return deepFingerprintText(node.options);
}

export function questionContentHash(node) {
  return versioned({ t: node.type, s: fingerprintText(node.stem), o: optionsForHash(node) });
}

function answerForFingerprint(node) {
  const { answer } = node;
  if (answer === null || answer === undefined) return null;

  switch (node.type) {
    case 'MCQ':
    case 'MSQ': {
      const textByKey = new Map((node.options ?? []).map((entry) => [entry.key, fingerprintText(entry.text)]));
      return answer.keys.map((key) => textByKey.get(key) ?? `key:${key}`).sort();
    }
    case 'MATCH': {
      const left = new Map(node.options.left.map((entry) => [entry.key, fingerprintText(entry.text)]));
      const right = new Map(node.options.right.map((entry) => [entry.key, fingerprintText(entry.text)]));
      return answer.pairs.map(([l, r]) => [left.get(l), right.get(r)]).sort(compareCanonical);
    }
    case 'NAT':
      return 'value' in answer
        ? { v: String(answer.value), t: String(answer.tolerance ?? 0) }
        : { min: String(answer.min), max: String(answer.max) };
    case 'TRUE_FALSE':
      return answer.value;
    case 'FILL_IN_BLANK':
      return { a: answer.accepted.map(fingerprintText).sort(), c: Boolean(answer.caseSensitive) };
    case 'DESCRIPTIVE':
      return { m: fingerprintText(answer.modelAnswer), r: answer.rubric ? fingerprintText(answer.rubric) : null };
    default:
      return deepFingerprintText(answer);
  }
}

/**
 * Sets node.contentHash on every question and returns the paper fingerprint.
 * Must run after rules.js (which normalizes requiredAttempts N = M to null).
 */
export function computeFingerprints(tree) {
  const sections = [];
  const questions = [];

  const visit = (node) => {
    node.contentHash = questionContentHash(node);
    questions.push({
      d: node.depth,
      h: node.contentHash,
      m: hundredthsToDecimal(node.marks),
      n: hundredthsToDecimal(node.negativeMarks),
      a: answerForFingerprint(node),
    });
    node.children.forEach(visit);
  };

  for (const section of tree.sections) {
    sections.push({ n: section.questions.length, r: section.requiredAttempts, i: section.implicit });
    section.questions.forEach(visit);
  }

  return versioned({ s: sections, q: questions });
}
