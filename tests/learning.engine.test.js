import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildLearningData, loadLearningData } from '../src/modules/learning/learning.data.js';
import {
  AI_ITEM_LABEL,
  AUTHORED_ITEM_LABEL,
  analyseWeaknesses,
  buildPracticePlan,
  difficultyLevel,
  generatedItemLabel,
  resolveAttempt,
  validateGeneratedItem,
} from '../src/modules/learning/learning.engine.js';
import { createLearnerStore } from '../src/modules/learning/learning.store.js';
import { goodItem, learningRaw } from './helpers/learningSample.js';

const data = buildLearningData(learningRaw());
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const att = (questionId, fraction) => ({ questionId, fraction });
const statusOf = (attempts, cid = 'c.w01.a') => analyseWeaknesses(data, attempts).concepts.find((c) => c.conceptId === cid)?.status;

describe('buildLearningData', () => {
  test('applies aliases, excludes MANUAL rows, batch overrides v2, leaves missing mappings unmapped', () => {
    assert.deepEqual(data.questions.get('P1#1').mapping.entries.map((e) => e.conceptId), ['c.w01.a']);
    assert.equal(data.questions.get('P1#5').mapping.status, 'excluded');
    assert.equal(data.questions.get('P1#6').mapping.status, 'unmapped');
    assert.equal(data.questions.get('P3#4').mapping.status, 'unmapped');
    assert.equal(data.questions.get('P3#4').mapping.source, 'batch');
    assert.equal(data.questions.get('P2#2').mapping.tier, 'stem-read');
    assert.equal(data.questions.get('H1#1').holdout, true);
  });

  test('multi-concept weights are split and sum to 1', () => {
    const e = data.questions.get('P1#4').mapping.entries;
    assert.deepEqual(e.map((x) => [x.conceptId, x.weight]), [['c.w01.b', 0.5], ['c.w02.c', 0.5]]);
  });

  test('frequency uses training papers only (holdout-only concept is 0)', () => {
    assert.equal(data.frequency.get('c.w01.a'), 1);
    assert.equal(data.frequency.get('c.w02.d'), 0);
    assert.ok(Math.abs(data.frequency.get('c.w01.b') - 2 / 3) < 1e-9);
  });

  for (const [label, mutate, code] of [
    ['unknown concept', (r) => (r.v2[0].mappings[0].concepts[0].id = 'c.w09.nope'), 'LEARNING_DATA_INVALID'],
    ['duplicate question', (r) => r.baseline.questions.push({ ...r.baseline.questions[0] }), 'LEARNING_DATA_INVALID'],
    ['bad batch weights', (r) => (r.batches[1].entries[0].weight = 0.7), 'LEARNING_DATA_INVALID'],
  ]) {
    test(`${label} is rejected`, () => {
      const raw = learningRaw();
      mutate(raw);
      assert.throws(() => buildLearningData(raw), (e) => e.code === code && e.statusCode === 500);
    });
  }

  test('missing files → 503 LEARNING_DATA_UNAVAILABLE', () => {
    assert.throws(
      () => loadLearningData({ baselineDir: '/nonexistent-dir', mappingDir: '/nonexistent-dir' }),
      (e) => e.code === 'LEARNING_DATA_UNAVAILABLE' && e.statusCode === 503,
    );
  });
});

describe('difficulty + attempts', () => {
  test('difficulty proxy levels', () => {
    assert.equal(difficultyLevel({ type: 'MCQ', marks: 2 }), 1);
    assert.equal(difficultyLevel({ type: 'MCQ', marks: 3 }), 2);
    assert.equal(difficultyLevel({ type: 'MSQ', marks: 3 }), 3);
    assert.equal(difficultyLevel({ type: 'MCQ', marks: 4 }), 3);
  });

  test('resolveAttempt: unknown question and impossible marks', () => {
    assert.throws(() => resolveAttempt(data, { questionId: 'X#1', correct: true }), (e) => e.code === 'UNKNOWN_QUESTION');
    assert.throws(() => resolveAttempt(data, { questionId: 'P1#1', awardedMarks: 3 }), (e) => e.code === 'VALIDATION_ERROR');
    assert.equal(resolveAttempt(data, { questionId: 'P1#3', awardedMarks: 1 }).fraction, 0.25);
  });
});

describe('analyseWeaknesses', () => {
  test('every status is reachable', () => {
    assert.equal(statusOf([att('P1#1', 1)]), 'insufficient-evidence');
    assert.equal(statusOf([att('P1#1', 1), att('P1#3', 1)]), 'strong');
    assert.equal(statusOf([att('P1#1', 0), att('P2#1', 0), att('P1#3', 1)]), 'foundation-gap');
    assert.equal(statusOf([att('P1#1', 1), att('P2#1', 1), att('P1#3', 0), att('P2#3', 0)]), 'application-difficulty');
    assert.equal(statusOf([att('P1#2', 0), att('P1#3', 0)]), 'weak-unclassified');
    assert.equal(statusOf([att('P1#2', 0.7), att('P1#3', 0.65)]), 'developing');
  });

  test('multi-concept attempts credit every mapped concept; unmapped are reported, not guessed', () => {
    const r = analyseWeaknesses(data, [att('P1#4', 0), att('P2#4', 0), att('P1#6', 1), att('P1#5', 1)]);
    assert.deepEqual(r.concepts.map((c) => c.conceptId).sort(), ['c.w01.b', 'c.w02.c']);
    assert.ok(r.concepts.every((c) => c.weakEvidence && c.reviewStatus === 'PROPOSED'));
    assert.deepEqual(r.unmappedAttempts.map((u) => u.questionId), ['P1#6', 'P1#5']);
  });

  test('weak concepts are ranked first', () => {
    const r = analyseWeaknesses(data, [att('P1#1', 1), att('P1#3', 1), att('P1#4', 0), att('P2#4', 0)]);
    assert.notEqual(r.concepts[0].status, 'strong');
  });
});

describe('buildPracticePlan', () => {
  test('ladder easiest first, excludes holdout + attempted, reassessment held back', () => {
    const plan = buildPracticePlan(data, 'c.w01.a', { attemptedIds: new Set(['P1#1']), status: 'foundation-gap' });
    const ids = [...plan.ladder, ...plan.reassessment].map((q) => q.questionId);
    assert.ok(ids.every((id) => !id.startsWith('H1')), 'no holdout items');
    assert.ok(!ids.includes('P1#1'), 'no attempted items');
    assert.equal(new Set(ids).size, ids.length, 'reassessment not in ladder');
    const levels = plan.ladder.map((q) => q.difficultyLevel);
    assert.deepEqual(levels, [...levels].sort((a, b) => a - b));
    assert.deepEqual(plan.reassessment.map((q) => q.questionId), ['P3#3', 'P2#3']);
    assert.ok(plan.ladder.every((q) => q.source === 'PAST_PAPER' && q.mappingReviewStatus === 'PROPOSED'));
    assert.equal(plan.unfamiliarVariations.status, 'NOT_GENERATED');
    assert.deepEqual(plan.unfamiliarVariations.grounding.notesPages, [1, 2]);
    assert.deepEqual(plan.unfamiliarVariations.grounding.resourceTitles, ['Video A']);
  });

  test('application-difficulty starts at level 2', () => {
    const plan = buildPracticePlan(data, 'c.w01.a', { attemptedIds: new Set(), status: 'application-difficulty', ladderSize: 3 });
    assert.equal(plan.startLevel, 2);
    assert.ok(plan.ladder.every((q) => q.difficultyLevel >= 2));
  });

  test('includeHoldout opt-in is explicit', () => {
    const plan = buildPracticePlan(data, 'c.w01.a', { attemptedIds: new Set(), includeHoldout: true, ladderSize: 20 });
    assert.ok([...plan.ladder, ...plan.reassessment].some((q) => q.paperId === 'H1'));
  });

  test('too small a bank: no reassessment, warning instead', () => {
    const plan = buildPracticePlan(data, 'c.w01.b', { attemptedIds: new Set() });
    assert.equal(plan.reassessment.length, 0);
    assert.ok(plan.warnings.length >= 1);
    assert.equal(plan.resources, null);
  });

  test('unknown concept → 404', () => {
    assert.throws(() => buildPracticePlan(data, 'c.w09.nope', { attemptedIds: new Set() }), (e) => e.statusCode === 404 && e.code === 'UNKNOWN_CONCEPT');
  });
});

describe('validateGeneratedItem', () => {
  test('valid item is labelled and never a past-paper question', () => {
    const out = validateGeneratedItem(data, goodItem());
    assert.equal(out.label, AI_ITEM_LABEL);
    assert.equal(out.isPastPaperQuestion, false);
    assert.equal(out.reviewStatus, 'UNREVIEWED');
  });

  for (const [label, overrides] of [
    ['duplicate option ids', { options: [{ id: 'a', text: 'x' }, { id: 'a', text: 'y' }], answer: ['a'] }],
    ['duplicate option texts', { options: [{ id: 'a', text: 'x' }, { id: 'b', text: ' X ' }], answer: ['a'] }],
    ['answer not an option', { answer: ['z'] }],
    ['MCQ with two answers', { answer: ['a', 'b'] }],
    ['ungrounded notes page', { grounding: { notesPages: [99] } }],
    ['unmapped resource title', { grounding: { notesPages: [1], resourceTitles: ['Invented lecture'] } }],
    ['unknown concept', { conceptId: 'c.w09.nope' }],
    ['email-like text', { explanation: 'mail someone@example.com' }],
  ]) {
    test(`rejects ${label}`, () => {
      assert.throws(() => validateGeneratedItem(data, goodItem(overrides)), (e) => e.code === 'INVALID_GENERATED_ITEM' && e.details.problems.length > 0);
    });
  }
});

describe('learner store limits', () => {
  test('per-learner limits → 409 LIMIT_EXCEEDED; learner capacity evicts the oldest', () => {
    const s = createLearnerStore({ maxLearners: 1, maxAttemptsPerLearner: 1, maxGeneratedPerLearner: 1 });
    s.addAttempts('aaa', [{ questionId: 'P1#1' }]);
    assert.throws(() => s.addAttempts('aaa', [{ questionId: 'P1#2' }]), (e) => e.code === 'LIMIT_EXCEEDED' && e.statusCode === 409);
    s.addGenerated('aaa', {});
    assert.throws(() => s.addGenerated('aaa', {}), (e) => e.code === 'LIMIT_EXCEEDED');
    s.addAttempts('bbb', [{ questionId: 'P1#2' }]);
    assert.equal(s.size(), 1);
    assert.equal(s.get('aaa'), null);
  });
});

const BASELINE_DIR = path.join(ROOT, 'academic-data/MAD1/QUIZ_1/baseline/v1');
const MAPPING_DIR = path.join(ROOT, 'academic-data/MAD1/QUIZ_1/concept-map-draft');
const haveReal = existsSync(path.join(BASELINE_DIR, 'baseline.json')) && existsSync(path.join(MAPPING_DIR, 'taxonomy.v3.draft.json'));

describe('real concept-layer data (read-only)', { skip: !haveReal && 'academic-data not present' }, () => {
  test('loads, 84 concepts, holdout excluded from frequency, no email-like strings in resources', () => {
    const real = loadLearningData({ baselineDir: BASELINE_DIR, mappingDir: MAPPING_DIR });
    assert.equal(real.concepts.size, 84);
    assert.ok(real.resources);
    const holdoutPapers = new Set([...real.questions.values()].filter((q) => q.holdout).map((q) => q.paperId));
    assert.ok(holdoutPapers.size > 0);
    for (const v of real.frequency.values()) assert.ok(v >= 0 && v <= 1);
    assert.equal(/\S+@\S+/.test(readFileSync(path.join(MAPPING_DIR, 'resources.v1.proposed.json'), 'utf8')), false);
  });
});

describe('regression: provenance labels and reassessment assignments', () => {
  test('label is derived from source: AI_GENERATED vs AUTHORED; unknown provenance is refused', () => {
    assert.equal(AI_ITEM_LABEL, 'AI-generated practice item');
    assert.equal(AUTHORED_ITEM_LABEL, 'Human-authored practice item');
    const ai = validateGeneratedItem(data, goodItem());
    assert.equal(ai.source, 'AI_GENERATED');
    assert.equal(ai.label, AI_ITEM_LABEL);
    const human = validateGeneratedItem(data, { ...goodItem(), source: 'AUTHORED' });
    assert.equal(human.source, 'AUTHORED');
    assert.equal(human.label, AUTHORED_ITEM_LABEL);
    assert.throws(() => generatedItemLabel('PAST_PAPER'), (e) => e.code === 'UNKNOWN_PROVENANCE');
    assert.throws(() => generatedItemLabel(undefined), (e) => e.code === 'UNKNOWN_PROVENANCE');
  });

  test('store: create once, never overwrite pending, keep completed unless explicitly replaced', () => {
    const s = createLearnerStore();
    const a = s.assignReassessment('u1', 'c.w01.a', ['P3#3', 'P2#3']);
    assert.ok(a.id.startsWith('rea-'));
    assert.equal(a.completed, false);
    assert.throws(() => s.assignReassessment('u1', 'c.w01.a', ['P1#2']), (e) => e.code === 'REASSESSMENT_PENDING' && e.statusCode === 409);
    assert.deepEqual(s.get('u1').reassessments.get('c.w01.a').questionIds, ['P3#3', 'P2#3']);
    a.completed = true;
    const kept = s.assignReassessment('u1', 'c.w01.a', ['P1#2']);
    assert.equal(kept.id, a.id);
    assert.deepEqual(kept.questionIds, ['P3#3', 'P2#3']);
    const renewed = s.assignReassessment('u1', 'c.w01.a', ['P1#2'], { replaceCompleted: true });
    assert.notEqual(renewed.id, a.id);
    assert.deepEqual(s.get('u1').reassessmentHistory.map((x) => x.id), [a.id]);
    assert.equal(s.get('u2'), null);
  });

  test('engine: an assigned reassessment is reused verbatim and kept out of the ladder', () => {
    const plan = buildPracticePlan(data, 'c.w01.a', { attemptedIds: new Set(), assignedReassessment: ['P2#3', 'P3#3'] });
    assert.deepEqual(plan.reassessment.map((q) => q.questionId), ['P2#3', 'P3#3']);
    assert.ok(plan.ladder.every((q) => !['P2#3', 'P3#3'].includes(q.questionId)));
  });
});
