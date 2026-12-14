import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uuidv7, UUID_PATTERN } from '../src/utils/uuidv7.js';
import { parseExamDate, hundredthsToDecimal, toHundredths, fingerprintText, normalizeText } from '../src/modules/ingestion/domain/normalize.js';
import { IssueCollector } from '../src/modules/ingestion/domain/issues.js';
import { validateStructure } from '../src/modules/ingestion/validators/structure.js';
import { validateRules } from '../src/modules/ingestion/validators/rules.js';
import { computeFingerprints } from '../src/modules/ingestion/domain/fingerprint.js';
import { buildRows } from '../src/modules/ingestion/domain/flatten.js';
import { validPaper, FIXED_NOW } from './helpers/fakeIngestionRepo.js';

function run(body) {
  const collector = new IssueCollector();
  const tree = validateStructure(body, collector);
  if (tree) validateRules(tree, collector, { today: FIXED_NOW() });
  return { tree, collector, codes: [...collector.errors, ...collector.warnings].map((issue) => issue.code) };
}

const fingerprintOf = (body) => {
  const { tree, collector } = run(body);
  assert.equal(collector.errors.length, 0, JSON.stringify(collector.errors));
  return computeFingerprints(tree);
};

test('uuidv7: format, version, variant and time ordering', () => {
  const a = uuidv7(1_700_000_000_000);
  const b = uuidv7(1_700_000_000_001);
  assert.match(a, UUID_PATTERN);
  assert.equal(a[14], '7');
  assert.ok('89ab'.includes(a[19]));
  assert.ok(a < b);
});

test('normalize: exam date precision, exact decimals, text normalization', () => {
  assert.deepEqual(
    [parseExamDate('2025-09-15').precision, parseExamDate('2025-09').iso, parseExamDate('2025').iso],
    ['DAY', '2025-09-01', '2025-01-01'],
  );
  assert.equal(parseExamDate('2025-02-30'), null);
  assert.equal(hundredthsToDecimal(toHundredths(14.5)), '14.50');
  assert.equal(hundredthsToDecimal(toHundredths(0.07)), '0.07');
  assert.equal(normalizeText('  a\r\nb  '), 'a\nb');
  assert.equal(fingerprintText('  Ｆｉｎｄ\n\tKEYS '), 'find keys');
});

test('valid paper: no errors, required attempts kept, totals computed', () => {
  const { collector, tree } = run(validPaper());
  assert.deepEqual(collector.errors, []);
  assert.deepEqual(collector.warnings, []);
  assert.equal(tree.sections[1].requiredAttempts, 1);
});

test('schema violations carry readable paths', () => {
  const body = validPaper();
  body.sections[0].questions[0].marks = 1.005;
  body.sections[0].questions[0].negitiveMarks = 1;
  const { collector, tree } = run(body);
  assert.equal(tree, null);
  const paths = collector.errors.map((e) => e.path);
  assert.ok(paths.includes('sections[0].questions[0].marks'));
  assert.ok(collector.errors.every((e) => e.code === 'SCHEMA_VIOLATION'));
});

test('exactly one of sections / questions', () => {
  const body = validPaper();
  body.questions = body.sections[0].questions;
  assert.ok(run(body).codes.includes('SCHEMA_VIOLATION'));
});

test('type-specific checks: answer keys, duplicate option keys, wrong answer shape', () => {
  const body = validPaper();
  const q1 = body.sections[0].questions[0];
  q1.options[2].key = 'a';
  q1.answer = { keys: ['D'] };
  body.sections[0].questions[1].answer = { value: 'yes' };
  const { codes } = run(body);
  assert.ok(codes.includes('DUPLICATE_OPTION_KEY'));
  assert.ok(codes.includes('INVALID_ANSWER_FOR_TYPE'));
});

test('answer key not among options', () => {
  const body = validPaper();
  body.sections[0].questions[0].answer = { keys: ['Z'] };
  assert.ok(run(body).codes.includes('ANSWER_KEY_NOT_IN_OPTIONS'));
});

test('containers cannot carry answers or topics', () => {
  const body = validPaper();
  Object.assign(body.sections[1].questions[0], { answer: { modelAnswer: 'x' }, topics: ['keys'] });
  const { codes } = run(body);
  assert.ok(codes.includes('CONTAINER_HAS_ANSWER'));
  assert.ok(codes.includes('CONTAINER_HAS_TOPICS'));
});

test('depth limit and question count limit', () => {
  const body = validPaper();
  const leaf = { number: 'x', type: 'DESCRIPTIVE', stem: 's', marks: 1 };
  body.sections[0].questions[1] = { number: 'd1', type: 'DESCRIPTIVE', stem: 's', marks: 1, subQuestions: [{ ...leaf, number: 'd2', subQuestions: [{ ...leaf, number: 'd3', subQuestions: [{ ...leaf, number: 'd4' }] }] }] };
  assert.ok(run(body).codes.includes('MAX_DEPTH_EXCEEDED'));

  const many = validPaper();
  delete many.sections;
  many.questions = Array.from({ length: 501 }, (_, i) => ({ ...leaf, number: String(i) }));
  assert.deepEqual(run(many).codes, ['TOO_MANY_QUESTIONS']);
});

test('marks rules: child sum, total, unequal choice, attempts', () => {
  const body = validPaper();
  body.sections[1].questions[0].subQuestions[1].marks = 2; // children 5 ≠ parent 6
  body.sections[1].questions[1].marks = 5; // choice between 6 and 5
  body.paper.totalMarks = 11; // computed: 4 + max(6, 5) = 10
  const { codes } = run(body);
  assert.ok(codes.includes('CHILD_MARKS_MISMATCH'));
  assert.ok(codes.includes('TOTAL_MARKS_MISMATCH'));
  assert.ok(codes.includes('UNEQUAL_CHOICE_MARKS'));

  const tooMany = validPaper();
  tooMany.sections[1].requiredAttempts = 3;
  assert.ok(run(tooMany).codes.includes('INVALID_REQUIRED_ATTEMPTS'));

  const all = validPaper();
  all.sections[1].requiredAttempts = 2;
  all.paper.totalMarks = 16;
  const result = run(all);
  assert.deepEqual(result.collector.errors, []);
  assert.ok(result.codes.includes('REQUIRED_ATTEMPTS_NORMALIZED'));
  assert.equal(result.tree.sections[1].requiredAttempts, null);
});

test('topic weight rules', () => {
  const body = validPaper();
  body.sections[0].questions[0].topics = [{ slug: 'normal-forms', weight: 0.5 }];
  body.sections[0].questions[1].topics = ['keys', 'keys'];
  body.sections[1].questions[0].subQuestions[0].topics = [{ slug: 'keys', weight: 0.6 }, { slug: 'functional-dependencies', weight: 0.6 }];
  body.sections[1].questions[1].topics = ['sql', { slug: 'keys', weight: 0.5 }];
  const { codes } = run(body);
  for (const code of ['SINGLE_TOPIC_WEIGHT_NOT_ONE', 'DUPLICATE_TOPIC', 'TOPIC_WEIGHTS_SUM', 'MISSING_TOPIC_WEIGHT']) {
    assert.ok(codes.includes(code), code);
  }
});

test('warnings do not block: unmapped, missing answer, negative marks, date outside year', () => {
  const body = validPaper();
  delete body.sections[0].questions[0].topics;
  delete body.sections[0].questions[0].answer;
  body.sections[0].questions[1].negativeMarks = 3;
  body.paper.examDate = '2024-01';
  const { collector } = run(body);
  assert.deepEqual(collector.errors, []);
  assert.deepEqual(
    collector.warnings.map((w) => w.code).sort(),
    ['EXAM_DATE_OUTSIDE_ACADEMIC_YEAR', 'MISSING_ANSWER', 'NEGATIVE_MARKS_EXCEED_MARKS', 'UNMAPPED_QUESTION'],
  );
});

test('future exam date, duplicate labels and numbers are errors', () => {
  const body = validPaper();
  body.paper.examDate = '2027-01-01';
  body.paper.academicYear = '2026-27';
  body.sections[1].label = 'a';
  body.sections[1].questions[1].number = '1';
  const { codes } = run(body);
  for (const code of ['EXAM_DATE_IN_FUTURE', 'DUPLICATE_SECTION_LABEL', 'DUPLICATE_QUESTION_NUMBER']) assert.ok(codes.includes(code), code);
});

test('fingerprint ignores identity, labels, numbering, option order, whitespace, topics, metadata', () => {
  const base = fingerprintOf(validPaper());
  const variant = validPaper();
  variant.paper = { ...variant.paper, academicYear: '2024-25', examDate: '2024-09-15', title: 'Other', metadata: { a: 1 } };
  variant.sections[0].label = 'Part I';
  variant.sections[0].questions[0].number = 'Q1';
  variant.sections[0].questions[0].options.reverse();
  variant.sections[0].questions[0].options.forEach((o, i) => { o.key = 'ABC'[i]; });
  variant.sections[0].questions[0].answer = { keys: ['B'] }; // B is still "2NF" after reversal
  variant.sections[0].questions[0].stem = '  which NORMAL form   removes partial dependencies? ';
  variant.sections[1].questions[1].topics = ['keys'];
  variant.sections[0].questions[1].explanation = 'by definition';
  assert.equal(fingerprintOf(variant), base);
});

test('fingerprint changes with marks, answers, structure and stems', () => {
  const base = fingerprintOf(validPaper());
  const mutations = [
    (b) => { b.sections[0].questions[1].answer = { value: false }; },
    (b) => { b.sections[0].questions[0].answer = { keys: ['C'] }; },
    (b) => { b.sections[1].questions[1].stem = 'Different question'; },
    (b) => { b.sections[1].requiredAttempts = undefined; b.paper.totalMarks = 16; },
    (b) => { b.sections[0].questions[1].negativeMarks = 0.5; },
  ];
  for (const mutate of mutations) {
    const body = validPaper();
    mutate(body);
    assert.notEqual(fingerprintOf(body), base);
  }
});

test('content hash ignores marks and answers but not stem', () => {
  const a = run(validPaper()).tree;
  computeFingerprints(a);
  const changed = validPaper();
  changed.sections[0].questions[0].marks = 3;
  changed.sections[0].questions[0].answer = { keys: ['C'] };
  changed.sections[0].questions[1].marks = 1;
  changed.paper.totalMarks = 10;
  const b = run(changed).tree;
  computeFingerprints(b);
  assert.equal(a.sections[0].questions[0].contentHash, b.sections[0].questions[0].contentHash);
  assert.match(a.sections[0].questions[0].contentHash, /^v1:[0-9a-f]{64}$/);
  assert.notEqual(a.sections[0].questions[0].contentHash, a.sections[0].questions[1].contentHash);
});

test('buildRows: document-order positions, parents before children, decimal strings', () => {
  const { tree } = run(validPaper());
  tree.sections.forEach((s) => s.questions.forEach(function tag(n) { n.topics.forEach((r) => { r.topicId = r.slug; }); n.children.forEach(tag); }));
  const fingerprint = computeFingerprints(tree);
  let n = 0;
  const rows = buildRows(tree, { assessmentTypeId: 'at', jobId: 'job', fingerprint, newId: () => `id${(n += 1)}` });
  assert.equal(rows.paper.totalMarks, '10.00');
  assert.equal(rows.sections.length, 2);
  assert.deepEqual(rows.questionLevels.map((level) => level.length), [4, 2]);
  const all = rows.questionLevels.flat().sort((a, b) => a.position - b.position);
  assert.deepEqual(all.map((q) => q.number), ['1', '2', '3', '3(a)', '3(b)', '4']);
  const parent = all.find((q) => q.number === '3');
  assert.ok(all.filter((q) => q.parentId === parent.id).every((child) => child.sectionId === parent.sectionId));
  assert.equal(rows.topics.find((t) => t.topicId === 'keys' && t.weight === '0.500').weight, '0.500');
  assert.equal(rows.topics.find((t) => t.topicId === 'sql').weight, '1.000');
});
