#!/usr/bin/env node
/**
 * Corrections workflow CLI (offline; never touches the database; never overwrites a file).
 *
 *   add     record a correction (status "proposed" by default; "approved" needs --reviewer, a human)
 *           --paper <id> --question <n|paper> --field <field> (--value <text> | --value-json <json>)
 *           --page <pdf page> [--figure pNN-iMM] --reason <text> --proposed-by <name>
 *           [--status proposed|approved --reviewer <name>] [--supersedes Cnnnn] [--note <text>]
 *   review  approve or reject an earlier correction:   --id Cnnnn --status approved|rejected --reviewer <name> [--note]
 *   triage  record review progress without changing status: --id Cnnnn --triage awaiting-final-confirmation|pending-visual-review --reviewer <name> [--note]
 *   verify  check the hash chain of the log
 *   list    [--paper <id>] show corrections with their current status
 *   apply   --paper <id> [--dry-run]   build the next version json/<id>.v<N>.json from the ORIGINAL json/<id>.json
 *           plus every approved, non-superseded correction; validates offline; refuses to write if invalid.
 *
 * Fields: stem | stem#L<n> | options | options.<KEY>.text | marks | type | topics | explanation | difficulty
 *         paper.title | paper.examDate | paper.instructions | paper.durationMinutes (with --question paper)
 * Common: --base <QUIZ dir> (default academic-data/MAD1/QUIZ_1), --catalog <catalog json>
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  readLog, verifyChain, appendEntry, correctionStates, effectiveCorrections, applyCorrections,
  getValue, findQuestion, marksAccounting, nextVersion, sha256,
} from './lib/corrections.js';
import { IssueCollector } from '../../src/modules/ingestion/domain/issues.js';
import { validateStructure } from '../../src/modules/ingestion/validators/structure.js';
import { validateRules } from '../../src/modules/ingestion/validators/rules.js';

const [command, ...rest] = process.argv.slice(2);
const { values: a } = parseArgs({
  args: rest,
  options: {
    base: { type: 'string', default: 'academic-data/MAD1/QUIZ_1' },
    catalog: { type: 'string', default: 'academic-data/MAD1/catalog-draft/MAD1.catalog.draft.json' },
    paper: { type: 'string' }, question: { type: 'string' }, field: { type: 'string' },
    value: { type: 'string' }, 'value-json': { type: 'string' }, page: { type: 'string' }, figure: { type: 'string' },
    reason: { type: 'string' }, 'proposed-by': { type: 'string' }, status: { type: 'string' }, reviewer: { type: 'string' },
    supersedes: { type: 'string' }, triage: { type: 'string' }, note: { type: 'string' }, id: { type: 'string' }, 'dry-run': { type: 'boolean', default: false },
  },
});
const LOG = path.join(a.base, 'corrections', 'corrections.jsonl');
const originalPath = (id) => path.join(a.base, 'json', `${id}.json`);
const need = (...keys) => { for (const k of keys) if (a[k] === undefined) throw new Error(`--${k} is required`); };
const loadOriginal = (id) => {
  const raw = fs.readFileSync(originalPath(id));
  return { paper: JSON.parse(raw), sha: sha256(raw) };
};

function cmdAdd() {
  need('paper', 'question', 'field', 'page', 'reason', 'proposed-by');
  if ((a.value === undefined) === (a['value-json'] === undefined)) throw new Error('give exactly one of --value or --value-json');
  const { paper, sha } = loadOriginal(a.paper);
  const target = { question: a.question === 'paper' ? null : a.question, field: a.field };
  if (target.question !== null && !findQuestion(paper, target.question)) throw new Error(`question ${target.question} not in ${a.paper}`);
  const status = a.status ?? 'proposed';
  const entries = readLog(LOG);
  const n = entries.filter((e) => e.kind === 'correction').length + 1;
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  const entry = appendEntry(LOG, {
    kind: 'correction',
    correctionId: `C${String(n).padStart(4, '0')}`,
    paperId: a.paper,
    baseSha256: sha,
    target,
    originalValue: getValue(paper, target), // always captured from the ORIGINAL extracted JSON
    correctedValue: a['value-json'] !== undefined ? JSON.parse(a['value-json']) : a.value,
    sourceRef: { page: Number(a.page), figure: a.figure ?? null, file: paper.source?.filename ?? null },
    reason: a.reason,
    proposedBy: a['proposed-by'],
    review: { status, by: status === 'proposed' ? null : a.reviewer ?? null, note: a.note ?? null },
    supersedes: a.supersedes ?? null,
  });
  console.log(`appended ${entry.correctionId} (seq ${entry.seq}, ${status}) → ${LOG}`);
}

function cmdReview() {
  need('id', 'status', 'reviewer');
  const entry = appendEntry(LOG, { kind: 'review', correctionId: a.id, status: a.status, by: a.reviewer, note: a.note ?? null });
  console.log(`appended review of ${a.id}: ${a.status} by ${a.reviewer} (seq ${entry.seq})`);
}

function cmdTriage() {
  need('id', 'triage', 'reviewer');
  const entry = appendEntry(LOG, { kind: 'triage', correctionId: a.id, triage: a.triage, by: a.reviewer, note: a.note ?? null });
  console.log(`appended triage of ${a.id}: ${a.triage} (seq ${entry.seq}); status unchanged`);
}

function cmdVerify() {
  const v = verifyChain(readLog(LOG));
  console.log(v.ok ? `ok: ${v.count} entries, chain intact (head ${v.head.slice(0, 12)}…)` : `FAILED:\n  ${v.errors.join('\n  ')}`);
  if (!v.ok) process.exitCode = 1;
}

function cmdList() {
  const entries = readLog(LOG);
  const papers = a.paper ? [a.paper] : [...new Set(entries.filter((e) => e.kind === 'correction').map((e) => e.paperId))];
  for (const p of papers) {
    console.log(p);
    for (const c of correctionStates(entries, p)) {
      console.log(`  ${c.correctionId} ${c.status.padEnd(8)} ${(c.triage ?? '-').padEnd(27)} Q${c.target.question ?? 'paper'} ${c.target.field}${c.supersededBy ? ` (superseded by ${c.supersededBy})` : ''}: ${JSON.stringify(c.originalValue).slice(0, 50)} → ${JSON.stringify(c.correctedValue).slice(0, 50)}`);
    }
  }
}

function cmdApply() {
  need('paper');
  const entries = readLog(LOG);
  const chain = verifyChain(entries);
  if (!chain.ok) throw new Error(`corrections log failed verification: ${chain.errors.join('; ')}`);
  const { paper: original, sha } = loadOriginal(a.paper);
  const states = correctionStates(entries, a.paper);
  const effective = effectiveCorrections(entries, a.paper);
  const counts = states.reduce((m, c) => ({ ...m, [c.status]: (m[c.status] ?? 0) + 1 }), {});
  console.log(`${a.paper}: ${states.length} corrections ${JSON.stringify(counts)}; ${effective.length} approved and effective`);
  if (effective.length === 0) { console.log('nothing approved to apply; no new version written'); return; }

  const catalog = JSON.parse(fs.readFileSync(a.catalog, 'utf8'));
  const slugs = new Set(); const walk = (ts) => ts.forEach((t) => { slugs.add(t.slug); walk(t.children ?? []); }); walk(catalog.topics);
  const { paper, applied, derived } = applyCorrections(original, effective, { originalSha256: sha, catalogSlugs: slugs });
  const target = nextVersion(path.join(a.base, 'json'), a.paper);
  paper.paper.metadata.revision = {
    version: target.version,
    base: { file: `json/${a.paper}.json`, sha256: sha },
    correctionsLog: { file: 'corrections/corrections.jsonl', entries: chain.count, headHash: chain.head },
    applied, derived, appliedAt: new Date().toISOString(),
  };
  paper.paper.metadata.pipeline = { ...paper.paper.metadata.pipeline, review: `human corrections applied (v${target.version})` };

  const collector = new IssueCollector();
  const tree = validateStructure(paper, collector);
  if (tree) validateRules(tree, collector, { today: new Date() });
  const marks = marksAccounting(paper);
  console.log(`validation: ${collector.errors.length} errors, ${collector.warnings.length} warnings; marks top-level ${marks.topLevel}, leaves ${marks.leaves}, declared ${marks.declared}, consistent ${marks.consistent}`);
  for (const d of derived) console.log(`  derived: Q${d.question} marks ${d.from} → ${d.to}`);
  if (collector.hasErrors || !marks.consistent) {
    for (const e of collector.errors) console.log(`  ERROR ${e.code} ${e.message}`);
    throw new Error('corrected paper is invalid; no version written');
  }
  if (a['dry-run']) { console.log(`dry run: would write ${target.path} with ${applied.length} corrections`); return; }
  fs.writeFileSync(target.path, `${JSON.stringify(paper, null, 2)}\n`, { flag: 'wx' });
  console.log(`wrote ${target.path} (v${target.version}, ${applied.length} corrections); original ${originalPath(a.paper)} unchanged`);
}

const commands = { triage: cmdTriage, add: cmdAdd, review: cmdReview, verify: cmdVerify, list: cmdList, apply: cmdApply };
if (!commands[command]) { console.error(`usage: corrections.mjs <${Object.keys(commands).join('|')}> [options]`); process.exit(2); }
try { commands[command](); } catch (err) { console.error(`error: ${err.message}`); process.exit(1); }
