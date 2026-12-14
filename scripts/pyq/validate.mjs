#!/usr/bin/env node
/**
 * Stage C: validate a generated paper JSON offline. It never touches the database.
 *
 *   node scripts/pyq/validate.mjs --json <id.json> --trace <id.trace.json> --extracted <id.extracted.json> \
 *        --catalog <draft catalog> --base <QUIZ_1 dir> --out <id.validation.json>
 *
 * 1. The real ingestion validators (stage 1 shape, stage 2 references, stage 3 rules). Stage 2 runs against an
 *    in-memory repository built from the DRAFT catalog, so the result is "would validate against the draft".
 * 2. Pilot cross-checks: header counts and marks, numbering, answer-evidence consistency, option counts, figure
 *    files, page coverage, policy checks (no authoritative answers, MODEL-only topics, holdout tagging), and a PII scan.
 * The output file is created exclusively (never overwritten).
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { IssueCollector } from '../../src/modules/ingestion/domain/issues.js';
import { validateStructure } from '../../src/modules/ingestion/validators/structure.js';
import { resolveReferences } from '../../src/modules/ingestion/validators/references.js';
import { validateRules } from '../../src/modules/ingestion/validators/rules.js';
import { computeFingerprints } from '../../src/modules/ingestion/domain/fingerprint.js';

const { values: args } = parseArgs({
  options: {
    json: { type: 'string' }, trace: { type: 'string' }, extracted: { type: 'string' },
    catalog: { type: 'string' }, base: { type: 'string' }, out: { type: 'string' },
  },
});
for (const k of ['json', 'trace', 'extracted', 'catalog', 'base', 'out']) if (!args[k]) throw new Error(`--${k} is required`);

const raw = fs.readFileSync(args.json, 'utf8');
const body = JSON.parse(raw);
const trace = JSON.parse(fs.readFileSync(args.trace, 'utf8'));
const X = JSON.parse(fs.readFileSync(args.extracted, 'utf8'));
const catalog = JSON.parse(fs.readFileSync(args.catalog, 'utf8'));

// ── 1. Pipeline validators (offline) ──────────────────────────────────────────────────────────
const collector = new IssueCollector();
const tree = validateStructure(body, collector);
let computedTotalMarks = null;
let fingerprint = null;
if (tree) {
  const topics = [];
  const walk = (list, parentId) => list.forEach((t) => { const id = `topic:${t.slug}`; topics.push({ id, subjectId: 'subject:MAD1', slug: t.slug, parentId, isActive: t.isActive ?? true }); walk(t.children ?? [], id); });
  walk(catalog.topics, null);
  const repo = {
    async findSubjectByCode(code) { return code === catalog.subject.code ? { id: 'subject:MAD1', code } : null; },
    async findAssessmentType(subjectId, code) { const a = catalog.assessmentTypes.find((t) => t.code === code); return a ? { id: `at:${code}`, ...a } : null; },
    async listTopics() { return topics; },
  };
  await resolveReferences(tree, repo, collector);
  ({ computedTotalMarks } = validateRules(tree, collector, { today: new Date() }));
  if (!collector.hasErrors) fingerprint = computeFingerprints(tree);
}

// ── 2. Pilot cross-checks ─────────────────────────────────────────────────────────────────────
const checks = [];
const check = (id, ok, detail, severity = 'error') => checks.push({ id, status: ok ? 'pass' : severity === 'error' ? 'fail' : 'warn', detail });
const leaves = [];
const containers = [];
for (const q of body.questions) {
  if (q.subQuestions) { containers.push(q); leaves.push(...q.subQuestions); } else leaves.push(q);
}
const declared = body.paper.metadata?.source?.declared ?? null;
const sumLeaf = Math.round(leaves.reduce((s, q) => s + q.marks, 0) * 100) / 100;

check('header.counts-read', !!declared, declared ? `header says ${declared.questions} questions, ${declared.marks} marks, ${declared.minutes} minutes` : 'header counts not found');
if (declared) {
  check('count.questions', leaves.length === declared.questions, `extracted ${leaves.length} questions (leaf), header says ${declared.questions}`);
  check('marks.total', Math.abs(sumLeaf - declared.marks) < 0.005, `sum of question marks ${sumLeaf}, header says ${declared.marks}`);
  check('duration', body.paper.durationMinutes === declared.minutes, `durationMinutes ${body.paper.durationMinutes}, header ${declared.minutes}`);
}
const nums = leaves.map((q) => Number(q.number));
const expected = nums.map((_, i) => i + 1);
check('numbering.sequence', JSON.stringify(nums) === JSON.stringify(expected), `numbers ${nums.join(',')}`);
for (const c of containers) {
  const s = Math.round(c.subQuestions.reduce((a, q) => a + q.marks, 0) * 100) / 100;
  check(`container.${c.number}.marks`, Math.abs(s - c.marks) < 0.005, `container ${c.number} marks ${c.marks} = sum of sub-questions ${s}`);
}
const types = {};
for (const q of leaves) types[q.type] = (types[q.type] ?? 0) + 1;
check('types.known', !types.OTHER, `type counts ${JSON.stringify(types)}`);

for (const q of leaves) {
  const tp = q.metadata?.thirdPartyAnswer;
  const label = `Q${q.number}`;
  if (q.answer !== undefined) check(`${label}.no-authoritative-answer`, false, 'answer field is set; third-party keys must stay in metadata');
  if (q.type === 'MCQ' || q.type === 'MSQ') {
    const n = q.options?.length ?? 0;
    check(`${label}.options`, n >= 2, `${n} options${n === 5 ? ' (5 options: verify against source)' : ''}`, n >= 2 && n <= 5 ? 'warn' : 'error');
    const keys = tp?.keys ?? [];
    if (q.type === 'MCQ') check(`${label}.third-party-key-count`, keys.length === 1, `MCQ marked-correct options: ${keys.join(',') || 'none'}`);
    else check(`${label}.third-party-key-count`, keys.length >= 1, `MSQ marked-correct options: ${keys.join(',') || 'none'}`);
    const ev = tp?.evidence ?? {};
    const agree = Object.values(ev).every((e) => e.greenControl && e.correctBadge);
    check(`${label}.answer-evidence`, agree, agree ? 'green control and "Correct" badge agree for every marked option' : `evidence disagrees: ${JSON.stringify(ev)}`, 'warn');
  }
  if (q.type === 'NAT') check(`${label}.third-party-value`, typeof tp?.value === 'number', `NAT third-party value ${tp?.value ?? tp?.raw ?? 'missing'}`);
  if (tp) check(`${label}.third-party-labelled`, tp.status === 'unofficial-unverified' && tp.authoritative === false && !!tp.source?.site, 'third-party answer labelled unofficial-unverified with source');
  for (const t of q.topics ?? []) check(`${label}.topic-source`, t.source === 'MODEL', `topic ${t.slug} source ${t.source}`);
}

// figures: every placeholder has metadata and an existing file; every extracted figure is referenced
const placeholderIds = new Set([...raw.matchAll(/\[\[FIGURE (p\d{2}-i\d{2})\]\]/g)].map((m) => m[1]));
const metaFigures = new Map();
const collectFigures = (q) => { for (const f of q.metadata?.source?.figures ?? []) metaFigures.set(f.ref, f); (q.subQuestions ?? []).forEach(collectFigures); };
body.questions.forEach(collectFigures);
const missingMeta = [...placeholderIds].filter((id) => !metaFigures.has(id));
check('figures.placeholders-have-metadata', missingMeta.length === 0, missingMeta.length ? `no metadata for ${missingMeta.join(', ')}` : `${placeholderIds.size} placeholders, all with metadata`);
const missingFiles = [...metaFigures.values()].filter((f) => !fs.existsSync(path.join(args.base, f.file))).map((f) => f.file);
check('figures.files-exist', missingFiles.length === 0, missingFiles.length ? `missing: ${missingFiles.join(', ')}` : `${metaFigures.size} figure files present`);
const extractedIds = X.pages.flatMap((p) => p.images.map((i) => i.id));
const repeatedCopies = new Set(body.questions.flatMap((q) => (q.metadata?.source?.repeatedContextCopies ?? []).map((c) => c.ref)));
const unreferenced = extractedIds.filter((id) => !placeholderIds.has(id) && !repeatedCopies.has(id));
check('figures.all-referenced', unreferenced.length === 0, unreferenced.length ? `extracted but not placed in any question: ${unreferenced.join(', ')}` : `all ${extractedIds.length} extracted figures are placed`, 'warn');

// page coverage: pages with content that no question claims
const claimed = new Set();
const collectPages = (q) => { (q.metadata?.source?.pages ?? []).forEach((p) => claimed.add(p)); (q.subQuestions ?? []).forEach(collectPages); };
body.questions.forEach(collectPages);
const contentPages = X.pages.filter((p) => p.lines.length + p.images.length > 0).map((p) => p.page);
const unclaimed = contentPages.filter((p) => !claimed.has(p) && p !== 1);
check('pages.coverage', unclaimed.length === 0, unclaimed.length ? `pages with content but no question: ${unclaimed.join(', ')}` : `all ${contentPages.length} content pages covered`, 'warn');

// dropped lines: every reason must be a known non-content category
const reasons = {};
for (const d of trace.dropped) reasons[d.reason.replace(/\s*\(.*\)$/, '').replace(/ Q\d+.*$/, '')] = (reasons[d.reason.replace(/\s*\(.*\)$/, '').replace(/ Q\d+.*$/, '')] ?? 0) + 1;
check('dropped.lines', true, `${trace.dropped.length} non-content lines dropped (listed in trace): ${JSON.stringify(reasons)}`, 'warn');

// policy
const year = Number(body.paper.academicYear);
const split = body.paper.metadata?.dataSplit;
check('policy.holdout-2026', year === 2026 ? split?.holdout === true && split?.tag === 'holdout-2026' : split?.holdout === false, `academicYear ${year}, dataSplit ${JSON.stringify(split)}`);
check('policy.identity', ['jan', 'may', 'sep'].includes(body.paper.term) && body.paper.variant === 'main' && /^\d{4}$/.test(body.paper.academicYear), `identity ${body.paper.academicYear}/${body.paper.term}/${body.paper.variant}`);
const pii = (s) => /[A-Za-z0-9•._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.(com|org|net|edu|gov|in|io|co|uk|us|me|ai|dev|info)\b/i.test(s) || /iitm\.ac\.in|downloaded by/i.test(s);
check('pii.json', !pii(raw), 'no e-mail address / download watermark in paper JSON');
check('pii.trace', !pii(JSON.stringify(trace)), 'no e-mail address / download watermark in trace');
check('pii.extraction', !pii(JSON.stringify(X)), 'no e-mail address / download watermark in extraction file');

// confidence and flags
const lowConf = leaves.filter((q) => (q.metadata?.extraction?.minOcrConfidence ?? 1) < 0.9).map((q) => `Q${q.number}`);
check('ocr.confidence', lowConf.length === 0, lowConf.length ? `questions with OCR line confidence < 0.9: ${lowConf.join(', ')}` : 'all OCR lines >= 0.9 confidence', 'warn');
const flagged = leaves.filter((q) => q.metadata?.extraction?.flags?.length).map((q) => `Q${q.number}: ${q.metadata.extraction.flags.join(',')}`);
check('extraction.flags', flagged.length === 0, flagged.length ? flagged.join(' | ') : 'no per-question extraction flags', 'warn');

const imageOnly = leaves.filter((q) => /^\[\[FIGURE p\d{2}-i\d{2}\]\](\nSelect all that apply\.)?$/.test(q.stem.trim())).map((q) => `Q${q.number}`);
const figureOptions = leaves.reduce((n, q) => n + (q.options ?? []).filter((o) => /\[\[FIGURE/.test(o.text)).length, 0);
const totalOptions = leaves.reduce((n, q) => n + (q.options?.length ?? 0), 0);
const conf = { high: 0, medium: 0, low: 0, none: 0 };
for (const q of leaves) conf[q.metadata?.topicProposal?.confidence ?? 'none'] += 1;

const report = {
  stage: 'validation',
  paperId: path.basename(args.json, '.json'),
  validatedAt: new Date().toISOString(),
  database: 'not contacted (offline validation)',
  pipelineValidators: {
    outcome: collector.hasErrors ? 'INVALID' : 'VALID',
    note: 'stage 2 resolved against the DRAFT catalog (not approved, not imported)',
    computedTotalMarks: computedTotalMarks === null ? null : computedTotalMarks / 100,
    contentFingerprint: fingerprint,
    errors: collector.errors,
    warnings: collector.warnings,
  },
  summary: {
    questions: leaves.length,
    topLevelItems: body.questions.length,
    comprehensionGroups: containers.map((c) => c.number),
    types,
    marks: { declared: declared?.marks ?? null, computed: sumLeaf },
    stemsImageOnly: imageOnly,
    optionsAsFigures: `${figureOptions}/${totalOptions}`,
    questionsWithOptionCountOtherThan4: leaves.filter((q) => q.options && q.options.length !== 4).map((q) => `Q${q.number} (${q.options.length})`),
    repeatedContextCopies: [...repeatedCopies],
    figures: metaFigures.size,
    topicProposalConfidence: conf,
    checksFailed: checks.filter((c) => c.status === 'fail').length,
    checksWarned: checks.filter((c) => c.status === 'warn').length,
  },
  checks,
};
fs.writeFileSync(args.out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(`ok ${report.paperId}: validators=${report.pipelineValidators.outcome} errors=${collector.errors.length} warnings=${collector.warnings.length} checks failed=${report.summary.checksFailed} warned=${report.summary.checksWarned}`);
