import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  appendEntry, readLog, verifyChain, correctionStates, effectiveCorrections, applyCorrections, marksAccounting, nextVersion, sha256,
} from '../scripts/pyq/lib/corrections.js';

const CLI = path.resolve('scripts/pyq/corrections.mjs');

function samplePaper() {
  return {
    schemaVersion: 1, subjectCode: 'MAD1', assessmentCode: 'QUIZ_1',
    paper: { academicYear: '2022', term: 'sep', variant: 'main', examDate: '2022-10-16', totalMarks: 10, metadata: { pipeline: { generate: 'test' } } },
    source: { filename: 'x.pdf' },
    questions: [
      { number: '1', type: 'MCQ', stem: 'Pick one\n1 def f():\n2 return 1', marks: 2, options: [{ key: 'A', text: 'a )}' }, { key: 'B', text: '[[FIGURE p01-i02]]' }] },
      {
        number: '2-3', type: 'OTHER', stem: '[[FIGURE p02-i01]]\n\nBased on the above data, answer the given subquestions.', marks: 8,
        subQuestions: [
          { number: '2', type: 'MCQ', stem: 'Q two', marks: 4, options: [{ key: 'A', text: 'x' }, { key: 'B', text: 'y' }] },
          { number: '3', type: 'MCQ', stem: 'Q three', marks: 4, options: [{ key: 'A', text: 'x' }, { key: 'B', text: 'y' }] },
        ],
      },
    ],
  };
}

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pyq-corr-'));
  fs.mkdirSync(path.join(base, 'json'));
  fs.mkdirSync(path.join(base, 'corrections'));
  const raw = `${JSON.stringify(samplePaper(), null, 2)}\n`;
  fs.writeFileSync(path.join(base, 'json', 'P1.json'), raw);
  const catalog = path.join(base, 'catalog.json');
  fs.writeFileSync(catalog, JSON.stringify({ topics: [{ slug: 'w01-web-basics' }, { slug: 'w02-html-css' }] }));
  const run = (...args) => execFileSync('node', [CLI, ...args, '--base', base, '--catalog', catalog], { encoding: 'utf8' });
  return { base, raw, sha: sha256(raw), run, log: path.join(base, 'corrections', 'corrections.jsonl') };
}

const corr = (over = {}) => ({
  kind: 'correction', correctionId: 'C0001', paperId: 'P1', baseSha256: 'x', target: { question: '1', field: 'options.A.text' },
  originalValue: 'a )}', correctedValue: 'a }}', sourceRef: { page: 1, figure: null }, reason: 'OCR', proposedBy: 'model (Claude)',
  review: { status: 'proposed', by: null }, supersedes: null, ...over,
});

test('log is append-only with a hash chain; edits, deletions and reordering are detected', () => {
  const { log } = setup();
  appendEntry(log, corr());
  appendEntry(log, { kind: 'review', correctionId: 'C0001', status: 'approved', by: 'Reviewer A' });
  appendEntry(log, corr({ correctionId: 'C0002', target: { question: '2', field: 'stem' }, originalValue: 'Q two', correctedValue: 'Q 2' }));
  assert.equal(verifyChain(readLog(log)).ok, true);

  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  const edited = [...lines]; edited[0] = edited[0].replace('a }}', 'a ]]');
  fs.writeFileSync(`${log}.edit`, `${edited.join('\n')}\n`);
  assert.match(verifyChain(readLog(`${log}.edit`)).errors.join(), /hash mismatch/);
  fs.writeFileSync(`${log}.del`, `${[lines[0], lines[2]].join('\n')}\n`);
  assert.equal(verifyChain(readLog(`${log}.del`)).ok, false);
  fs.writeFileSync(`${log}.swap`, `${[lines[1], lines[0], lines[2]].join('\n')}\n`);
  assert.equal(verifyChain(readLog(`${log}.swap`)).ok, false);
  assert.throws(() => appendEntry(`${log}.edit`, corr({ correctionId: 'C0009' })), /failed verification/);
});

test('status rules: only humans approve; review events change status; supersession', () => {
  const { log } = setup();
  assert.throws(() => appendEntry(log, corr({ review: { status: 'approved', by: 'model (Claude)' } })), /human reviewer/);
  assert.throws(() => appendEntry(log, corr({ review: { status: 'approved', by: null } })), /reviewer name/);
  assert.throws(() => appendEntry(log, corr({ sourceRef: {} })), /sourceRef.page/);
  assert.throws(() => appendEntry(log, corr({ correctedValue: 'a )}' })), /equals originalValue/);
  appendEntry(log, corr());
  assert.throws(() => appendEntry(log, corr()), /duplicate correctionId/);
  assert.throws(() => appendEntry(log, { kind: 'review', correctionId: 'C0404', status: 'approved', by: 'R' }), /unknown correction/);
  appendEntry(log, { kind: 'review', correctionId: 'C0001', status: 'approved', by: 'Reviewer A' });
  appendEntry(log, corr({ correctionId: 'C0002', correctedValue: 'a }} ', supersedes: 'C0001', review: { status: 'approved', by: 'Reviewer A' } }));
  const states = correctionStates(readLog(log), 'P1');
  assert.equal(states.find((c) => c.correctionId === 'C0001').supersededBy, 'C0002');
  assert.deepEqual(effectiveCorrections(readLog(log), 'P1').map((c) => c.correctionId), ['C0002']);
  appendEntry(log, { kind: 'review', correctionId: 'C0002', status: 'rejected', by: 'Reviewer B' });
  assert.deepEqual(effectiveCorrections(readLog(log), 'P1'), []);
});

test('overlapping approved corrections (stem vs stem line) conflict', () => {
  const { log } = setup();
  appendEntry(log, corr({ correctionId: 'C0001', target: { question: '1', field: 'stem' }, originalValue: 'x', correctedValue: 'y', review: { status: 'approved', by: 'R' } }));
  appendEntry(log, corr({ correctionId: 'C0002', target: { question: '1', field: 'stem#L2' }, originalValue: 'x', correctedValue: 'z', review: { status: 'approved', by: 'R' } }));
  assert.throws(() => effectiveCorrections(readLog(log), 'P1'), /conflicting/);
});

test('apply: original untouched, line-level code fix keeps line numbers, placeholders protected, value drift caught', () => {
  const original = samplePaper();
  const frozen = structuredClone(original);
  const fix = [
    corr({ baseSha256: 'S', review: { status: 'approved', by: 'R' } }),
    corr({ correctionId: 'C0002', baseSha256: 'S', target: { question: '1', field: 'stem#L3' }, originalValue: '2 return 1', correctedValue: '2     return 1', review: { status: 'approved', by: 'R' } }),
  ];
  const { paper, applied } = applyCorrections(original, fix, { originalSha256: 'S' });
  assert.deepEqual(original, frozen);
  assert.equal(paper.questions[0].options[0].text, 'a }}');
  assert.equal(paper.questions[0].stem, 'Pick one\n1 def f():\n2     return 1');
  assert.deepEqual(paper.questions[0].metadata.corrections, ['C0001', 'C0002']);
  assert.equal(applied.length, 2);

  const dropFigure = corr({ baseSha256: 'S', target: { question: '1', field: 'options.B.text' }, originalValue: '[[FIGURE p01-i02]]', correctedValue: 'OCR guess' });
  assert.throws(() => applyCorrections(original, [dropFigure], { originalSha256: 'S' }), /placeholder/);
  const keepFigure = { ...dropFigure, correctedValue: '[[FIGURE p01-i02]]\nTranscription: …' };
  assert.doesNotThrow(() => applyCorrections(original, [keepFigure], { originalSha256: 'S' }));
  assert.throws(() => applyCorrections(original, [corr({ baseSha256: 'S', originalValue: 'stale' })], { originalSha256: 'S' }), /no longer matches/);
  assert.throws(() => applyCorrections(original, [corr({ baseSha256: 'OTHER' })], { originalSha256: 'S' }), /different original/);
});

test('apply: container marks derived from parts, never double-counted; topics must be MANUAL catalog slugs', () => {
  const original = samplePaper();
  assert.equal(marksAccounting(original).consistent, true);
  assert.equal(marksAccounting(original).topLevel, 10);
  const childMarks = corr({ baseSha256: 'S', target: { question: '3', field: 'marks' }, originalValue: 4, correctedValue: 3 });
  const { paper, derived } = applyCorrections(original, [childMarks], { originalSha256: 'S' });
  assert.equal(paper.questions[1].marks, 7);
  assert.deepEqual(derived, [{ question: '2-3', field: 'marks', from: 8, to: 7, reason: 'container marks = sum of sub-question marks' }]);
  assert.equal(marksAccounting(paper).topLevel, 9); // 2 + 7, the parts are not added again
  assert.equal(marksAccounting(paper).leaves, 9);
  assert.throws(() => applyCorrections(original, [corr({ baseSha256: 'S', target: { question: '2-3', field: 'marks' }, originalValue: 8, correctedValue: 9 })], { originalSha256: 'S' }), /derived/);

  const slugs = new Set(['w01-web-basics']);
  const topic = (value) => corr({ baseSha256: 'S', target: { question: '2', field: 'topics' }, originalValue: undefined, correctedValue: value });
  assert.throws(() => applyCorrections(original, [topic([{ slug: 'w01-web-basics', source: 'MODEL' }])], { originalSha256: 'S', catalogSlugs: slugs }), /MANUAL/);
  assert.throws(() => applyCorrections(original, [topic([{ slug: 'w99-made-up', source: 'MANUAL' }])], { originalSha256: 'S', catalogSlugs: slugs }), /not in the catalog/);
  const ok = applyCorrections(original, [topic([{ slug: 'w01-web-basics', source: 'MANUAL' }])], { originalSha256: 'S', catalogSlugs: slugs });
  assert.deepEqual(ok.paper.questions[1].subQuestions[0].topics, [{ slug: 'w01-web-basics', source: 'MANUAL' }]);
});

test('CLI end-to-end: proposed corrections are not applied; approved ones produce v2 then v3; original never changes', () => {
  const { base, raw, run, log } = setup();
  run('add', '--paper', 'P1', '--question', '1', '--field', 'options.A.text', '--value', 'a }}', '--page', '1', '--reason', 'OCR read }} as )}', '--proposed-by', 'model (Claude)');
  assert.match(run('apply', '--paper', 'P1'), /nothing approved to apply/);
  assert.equal(fs.existsSync(path.join(base, 'json', 'P1.v2.json')), false);

  run('review', '--id', 'C0001', '--status', 'approved', '--reviewer', 'Reviewer A');
  assert.match(run('apply', '--paper', 'P1', '--dry-run'), /dry run: would write/);
  assert.equal(fs.existsSync(path.join(base, 'json', 'P1.v2.json')), false);
  assert.match(run('apply', '--paper', 'P1'), /wrote .*P1\.v2\.json/);
  const v2 = JSON.parse(fs.readFileSync(path.join(base, 'json', 'P1.v2.json'), 'utf8'));
  assert.equal(v2.questions[0].options[0].text, 'a }}');
  assert.equal(v2.paper.metadata.revision.version, 2);
  assert.equal(v2.paper.metadata.revision.base.sha256, sha256(raw));
  assert.deepEqual(v2.paper.metadata.revision.applied.map((x) => x.correctionId), ['C0001']);

  run('add', '--paper', 'P1', '--question', '2', '--field', 'stem', '--value', 'Question two', '--page', '2', '--reason', 'typo', '--proposed-by', 'Reviewer A', '--status', 'approved', '--reviewer', 'Reviewer A');
  assert.match(run('apply', '--paper', 'P1'), /P1\.v3\.json \(v3, 2 corrections\)/); // rebuilt from the original, cumulative
  assert.equal(fs.readFileSync(path.join(base, 'json', 'P1.json'), 'utf8'), raw);
  assert.equal(nextVersion(path.join(base, 'json'), 'P1').version, 4);
  assert.match(run('verify'), /chain intact/);
  assert.equal(readLog(log).length, 3);
});

test('triage events record progress but never approve, reject or apply', () => {
  const { log } = setup();
  appendEntry(log, corr());
  appendEntry(log, { kind: 'triage', correctionId: 'C0001', triage: 'awaiting-final-confirmation', by: 'Owner' });
  assert.throws(() => appendEntry(log, { kind: 'triage', correctionId: 'C0001', triage: 'approved', by: 'Owner' }), /triage must be/);
  const [state] = correctionStates(readLog(log), 'P1');
  assert.equal(state.status, 'proposed');
  assert.equal(state.triage, 'awaiting-final-confirmation');
  assert.deepEqual(effectiveCorrections(readLog(log), 'P1'), []);
  assert.equal(verifyChain(readLog(log)).ok, true);
});
