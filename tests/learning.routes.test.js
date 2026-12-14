import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = '';
process.env.INGESTION_API_KEY = '';

const { createApp } = await import('../src/app.js');
const { createPredictionService } = await import('../src/modules/prediction/prediction.service.js');
const { createLearningService } = await import('../src/modules/learning/learning.service.js');
const { buildLearningData } = await import('../src/modules/learning/learning.data.js');
const { AppError } = await import('../src/utils/AppError.js');
const { samplePrediction } = await import('./helpers/predictionSample.js');
const { goodItem, learningRaw } = await import('./helpers/learningSample.js');

const upCheck = async () => ({ status: 'up', latencyMs: 1 });
const BASE = '/api/v1/learning/mad1/quiz-1';

function conceptOutput(overrides = {}) {
  return {
    status: 'EXPERIMENTAL',
    subjectCode: 'MAD1',
    method: { holdoutExcludedFromTraining: true, trainingPapers: ['P1', 'P2', 'P3'] },
    coverage: { questions: 18, mapped: 12, unmapped: 6 },
    concepts: [
      { conceptId: 'c.w01.a', pAppear: 1, expectedMarks: 9, weakEvidence: true, reviewStatus: 'PROPOSED', range: { p10: 7, p50: 9, p90: 11, approximate: true } },
    ],
    ...overrides,
  };
}

async function start({ loadData = () => buildLearningData(learningRaw()), runConceptPrediction = async () => conceptOutput() } = {}) {
  const calls = [];
  const learningService = createLearningService({
    loadData,
    runConceptPrediction: async (o) => {
      calls.push(o);
      return runConceptPrediction(o);
    },
  });
  const predictionService = createPredictionService({ runPrediction: async () => samplePrediction() });
  const server = createApp({ checkDatabase: upCheck, predictionService, learningService }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const req = async (method, p, body) => {
    const res = await fetch(url + p, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  return { server, calls, req, close: () => new Promise((r) => server.close(r)) };
}

describe('learning API: happy path + flow', () => {
  let ctx;
  before(async () => (ctx = await start()));
  after(() => ctx.close());

  test('concepts list is labelled experimental/project-created, frequency excludes holdout', async () => {
    const { status, body } = await ctx.req('GET', `${BASE}/concepts`);
    assert.equal(status, 200);
    assert.equal(body.experimental, true);
    assert.match(body.labelSource, /project-created/);
    const d = body.concepts.find((c) => c.conceptId === 'c.w02.d');
    assert.equal(d.historicalPaperFrequency, 0);
    assert.equal(body.concepts.find((c) => c.conceptId === 'c.w01.a').hasResources, true);
  });

  test('resources: proposed, no invented lecture numbers/timestamps; 404s', async () => {
    const ok = await ctx.req('GET', `${BASE}/concepts/c.w01.a/resources`);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.status, 'PROPOSED');
    assert.ok(JSON.stringify(ok.body).includes('Video A'));
    assert.equal((await ctx.req('GET', `${BASE}/concepts/c.w01.b/resources`)).body.error.code, 'NO_RESOURCES');
    const unk = await ctx.req('GET', `${BASE}/concepts/c.w09.zz/resources`);
    assert.equal(unk.status, 404);
    assert.equal(unk.body.error.code, 'UNKNOWN_CONCEPT');
    assert.equal((await ctx.req('GET', `${BASE}/concepts/BAD/resources`)).status, 400);
  });

  test('attempts → weaknesses → practice → reassessment → progress', async () => {
    const L = '/learners/learner_1';
    const a = await ctx.req('POST', `${BASE}${L}/attempts`, {
      attempts: [
        { questionId: 'P1#1', correct: false },
        { questionId: 'P2#1', awardedMarks: 0 },
        { questionId: 'P1#3', correct: true },
        { questionId: 'P1#6', correct: true },
      ],
    });
    assert.equal(a.status, 201);
    assert.equal(a.body.recorded, 4);
    assert.deepEqual(a.body.unmappedQuestionIds, ['P1#6']);

    const w = await ctx.req('GET', `${BASE}${L}/weaknesses`);
    assert.equal(w.status, 200);
    assert.equal(w.body.concepts.find((c) => c.conceptId === 'c.w01.a').status, 'foundation-gap');
    assert.deepEqual(w.body.unmappedAttempts.map((u) => u.questionId), ['P1#6']);

    const p = await ctx.req('GET', `${BASE}${L}/practice`);
    assert.equal(p.status, 200);
    const plan = p.body.plans.find((x) => x.conceptId === 'c.w01.a');
    const ids = [...plan.ladder, ...plan.reassessment].map((q) => q.questionId);
    assert.ok(ids.every((id) => !id.startsWith('H1')));
    assert.ok(!ids.includes('P1#1') && !ids.includes('P1#3'));
    const assigned = plan.reassessment.map((q) => q.questionId);
    assert.ok(assigned.length >= 1);

    const mismatch = await ctx.req('POST', `${BASE}${L}/reassessment`, { conceptId: 'c.w01.a', attempts: [{ questionId: 'P1#2', correct: true }] });
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.body.error.code, 'REASSESSMENT_MISMATCH');
    assert.deepEqual(mismatch.body.error.details.assigned, assigned);

    const r = await ctx.req('POST', `${BASE}${L}/reassessment`, {
      conceptId: 'c.w01.a',
      attempts: assigned.map((questionId) => ({ questionId, correct: true })),
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.outcome, 'passed');

    const pr = await ctx.req('GET', `${BASE}${L}/progress`);
    assert.equal(pr.status, 200);
    const c = pr.body.concepts.find((x) => x.conceptId === 'c.w01.a');
    assert.deepEqual(c.reassessment, { assigned: true, completed: true });
    assert.equal(c.reassessmentAccuracy, 1);
  });

  test('reassessment without assignment → 409', async () => {
    const r = await ctx.req('POST', `${BASE}/learners/fresh_one/reassessment`, { conceptId: 'c.w01.a', attempts: [{ questionId: 'P1#1', correct: true }] });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'NO_REASSESSMENT');
  });

  test('practice with no attempts returns guidance, not a fabricated plan', async () => {
    const r = await ctx.req('GET', `${BASE}/learners/empty_one/practice`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.plans, []);
    assert.equal((await ctx.req('GET', `${BASE}/learners/empty_one/practice?conceptId=c.w09.zz`)).status, 404);
  });

  test('generated items: labelled, separate from past papers; invalid → 400', async () => {
    const L = `${BASE}/learners/gen_user/generated-items`;
    const ok = await ctx.req('POST', L, { item: goodItem() });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.isPastPaperQuestion, false);
    assert.ok(ok.body.label);
    const bad = await ctx.req('POST', L, { item: goodItem({ grounding: { notesPages: [99] } }) });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'INVALID_GENERATED_ITEM');
    const pastPaperish = await ctx.req('POST', L, { item: { ...goodItem(), paperId: 'P1' } });
    assert.equal(pastPaperish.status, 400);
    assert.equal(pastPaperish.body.error.code, 'VALIDATION_ERROR');
    const list = await ctx.req('GET', L);
    assert.equal(list.body.items.length, 1);
  });

  test('concept predictions: validated, options passed through, cached', async () => {
    const r = await ctx.req('GET', `${BASE}/concept-predictions?targetTotal=39&seed=3`);
    assert.equal(r.status, 200);
    assert.equal(r.body.experimental, true);
    assert.equal(r.body.method.holdoutExcludedFromTraining, true);
    assert.deepEqual(ctx.calls.at(-1), { targetTotal: 39, minTier: 'keyword', seed: 3 });
    const n = ctx.calls.length;
    await ctx.req('GET', `${BASE}/concept-predictions?targetTotal=39&seed=3`);
    assert.equal(ctx.calls.length, n);
  });

  test('existing week-level prediction route still works', async () => {
    const r = await ctx.req('GET', '/api/v1/predictions/mad1/quiz-1');
    assert.equal(r.status, 200);
    assert.equal(r.body.subjectCode, 'MAD1');
  });
});

describe('learning API: validation errors', () => {
  let ctx;
  before(async () => (ctx = await start()));
  after(() => ctx.close());

  const A = (body, learner = 'learner_x') => ctx.req('POST', `${BASE}/learners/${learner}/attempts`, body);

  for (const [label, fn, code] of [
    ['learnerId with an @', () => A({ attempts: [{ questionId: 'P1#1', correct: true }] }, 'a%40b.com'), 'VALIDATION_ERROR'],
    ['empty attempts', () => A({ attempts: [] }), 'VALIDATION_ERROR'],
    ['both awardedMarks and correct', () => A({ attempts: [{ questionId: 'P1#1', correct: true, awardedMarks: 1 }] }), 'VALIDATION_ERROR'],
    ['neither awardedMarks nor correct', () => A({ attempts: [{ questionId: 'P1#1' }] }), 'VALIDATION_ERROR'],
    ['duplicate questionIds', () => A({ attempts: [{ questionId: 'P1#1', correct: true }, { questionId: 'P1#1', correct: false }] }), 'VALIDATION_ERROR'],
    ['extra body key', () => A({ attempts: [{ questionId: 'P1#1', correct: true }], extra: 1 }), 'VALIDATION_ERROR'],
    ['marks above the maximum', () => A({ attempts: [{ questionId: 'P1#1', awardedMarks: 5 }] }), 'VALIDATION_ERROR'],
    ['unknown question', () => A({ attempts: [{ questionId: 'ZZ#1', correct: true }] }), 'UNKNOWN_QUESTION'],
    ['unknown query key', () => ctx.req('GET', `${BASE}/concept-predictions?foo=1`), 'VALIDATION_ERROR'],
    ['bad minTier', () => ctx.req('GET', `${BASE}/concept-predictions?minTier=gold`), 'VALIDATION_ERROR'],
    ['ladderSize too big', () => ctx.req('GET', `${BASE}/learners/learner_x/practice?ladderSize=99`), 'VALIDATION_ERROR'],
  ]) {
    test(`${label} → 400 ${code}`, async () => {
      const r = await fn();
      assert.equal(r.status, 400);
      assert.equal(r.body.error.code, code);
      assert.ok(r.body.error.requestId);
    });
  }
});

describe('learning API: dependency failures', () => {
  test('invalid concept-model output → 500 PREDICTION_FAILED (holdout flag must be true)', async () => {
    const ctx = await start({ runConceptPrediction: async () => conceptOutput({ method: { holdoutExcludedFromTraining: false, trainingPapers: [] } }) });
    try {
      const r = await ctx.req('GET', `${BASE}/concept-predictions`);
      assert.equal(r.status, 500);
      assert.equal(r.body.error.code, 'PREDICTION_FAILED');
    } finally {
      await ctx.close();
    }
  });

  test('runner 503 propagates and is not cached', async () => {
    let n = 0;
    const ctx = await start({
      runConceptPrediction: async () => {
        n += 1;
        throw new AppError(503, 'PREDICTION_UNAVAILABLE', 'no python');
      },
    });
    try {
      assert.equal((await ctx.req('GET', `${BASE}/concept-predictions`)).status, 503);
      await ctx.req('GET', `${BASE}/concept-predictions`);
      assert.equal(n, 2);
    } finally {
      await ctx.close();
    }
  });

  test('data unavailable → 503; no resources file → 503 on resources only', async () => {
    const down = await start({
      loadData: () => {
        throw new AppError(503, 'LEARNING_DATA_UNAVAILABLE', 'missing');
      },
    });
    try {
      const r = await down.req('GET', `${BASE}/concepts`);
      assert.equal(r.status, 503);
      assert.equal(r.body.error.code, 'LEARNING_DATA_UNAVAILABLE');
    } finally {
      await down.close();
    }
    const noRes = await start({ loadData: () => buildLearningData({ ...learningRaw(), resources: null }) });
    try {
      assert.equal((await noRes.req('GET', `${BASE}/concepts`)).status, 200);
      assert.equal((await noRes.req('GET', `${BASE}/concepts/c.w01.a/resources`)).status, 503);
    } finally {
      await noRes.close();
    }
  });
});

describe('learning API: reassessment lifecycle + provenance labels (regression)', () => {
  let ctx;
  before(async () => (ctx = await start()));
  after(() => ctx.close());

  const practice = async (learner) => {
    const r = await ctx.req('GET', `${BASE}/learners/${learner}/practice?conceptId=c.w01.a`);
    assert.equal(r.status, 200);
    return r.body.plans.find((x) => x.conceptId === 'c.w01.a');
  };
  const qids = (plan) => plan.reassessment.map((q) => q.questionId);

  test('repeated practice keeps the same reassessment id and question ids; it stays pending', async () => {
    const first = await practice('lc_repeat');
    assert.equal(first.reassessmentAssignment.status, 'pending');
    assert.ok(first.reassessmentAssignment.reassessmentId.startsWith('rea-'));
    assert.deepEqual(first.reassessmentAssignment.questionIds, qids(first));
    for (let i = 0; i < 3; i++) {
      const again = await practice('lc_repeat');
      assert.equal(again.reassessmentAssignment.reassessmentId, first.reassessmentAssignment.reassessmentId);
      assert.equal(again.reassessmentAssignment.assignedAt, first.reassessmentAssignment.assignedAt);
      assert.equal(again.reassessmentAssignment.status, 'pending');
      assert.deepEqual(qids(again), qids(first));
      assert.ok(again.ladder.every((q) => !qids(first).includes(q.questionId)));
    }
  });

  test('a pending reassessment survives later practice and attempts, and is not silently replaced', async () => {
    const L = 'lc_pending';
    const first = await practice(L);
    await ctx.req('POST', `${BASE}/learners/${L}/attempts`, { attempts: [{ questionId: 'P1#1', correct: false }] });
    const later = await practice(L);
    assert.equal(later.reassessmentAssignment.reassessmentId, first.reassessmentAssignment.reassessmentId);
    assert.deepEqual(qids(later), qids(first));
    const renew = await ctx.req('POST', `${BASE}/learners/${L}/reassessment/new`, { conceptId: 'c.w01.a' });
    assert.equal(renew.status, 409);
    assert.equal(renew.body.error.code, 'REASSESSMENT_PENDING');
    assert.equal(renew.body.error.details.reassessmentId, first.reassessmentAssignment.reassessmentId);
    assert.deepEqual(renew.body.error.details.assigned, qids(first));
  });

  test('submission validates against the original assignment, even after more practice', async () => {
    const L = 'lc_submit';
    const original = qids(await practice(L));
    await practice(L);
    await practice(L);
    const wrong = await ctx.req('POST', `${BASE}/learners/${L}/reassessment`, {
      conceptId: 'c.w01.a',
      attempts: [{ questionId: 'P1#2', correct: true }],
    });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error.code, 'REASSESSMENT_MISMATCH');
    assert.deepEqual(wrong.body.error.details.assigned, original);
    const ok = await ctx.req('POST', `${BASE}/learners/${L}/reassessment`, {
      conceptId: 'c.w01.a',
      attempts: original.map((questionId) => ({ questionId, correct: true })),
    });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.reassessmentId.startsWith('rea-'));
  });

  test('a completed reassessment stays completed; only the explicit action starts a new one', async () => {
    const L = 'lc_done';
    const first = await practice(L);
    const id = first.reassessmentAssignment.reassessmentId;
    const done = await ctx.req('POST', `${BASE}/learners/${L}/reassessment`, {
      conceptId: 'c.w01.a',
      attempts: qids(first).map((questionId) => ({ questionId, correct: false })),
    });
    assert.equal(done.status, 200);
    for (let i = 0; i < 2; i++) {
      const after = await practice(L);
      assert.equal(after.reassessmentAssignment.reassessmentId, id);
      assert.equal(after.reassessmentAssignment.status, 'completed');
      assert.ok(after.reassessmentAssignment.completedAt);
      assert.deepEqual(qids(after), qids(first));
    }
    const resubmit = await ctx.req('POST', `${BASE}/learners/${L}/reassessment`, {
      conceptId: 'c.w01.a',
      attempts: qids(first).map((questionId) => ({ questionId, correct: true })),
    });
    assert.equal(resubmit.status, 409);
    assert.equal(resubmit.body.error.code, 'REASSESSMENT_COMPLETED');
    let pr = await ctx.req('GET', `${BASE}/learners/${L}/progress`);
    let c = pr.body.concepts.find((x) => x.conceptId === 'c.w01.a');
    assert.deepEqual(c.reassessment, { assigned: true, completed: true });
    assert.equal(c.reassessmentAccuracy, 0);

    // Explicit lifecycle action: allowed only now, archives the completed one.
    const renew = await ctx.req('POST', `${BASE}/learners/${L}/reassessment/new`, { conceptId: 'c.w01.a' });
    if (renew.status === 201) {
      assert.notEqual(renew.body.reassessmentAssignment.reassessmentId, id);
      assert.equal(renew.body.reassessmentAssignment.status, 'pending');
      assert.equal(renew.body.previousReassessment.reassessmentId, id);
      assert.equal(renew.body.previousReassessment.status, 'completed');
      assert.ok(renew.body.reassessment.every((q) => !q.questionId.startsWith('H1')));
      pr = await ctx.req('GET', `${BASE}/learners/${L}/progress`);
      assert.equal(pr.body.totals.reassessmentsArchived, 1);
    } else {
      assert.equal(renew.status, 409);
      assert.equal(renew.body.error.code, 'NO_REASSESSMENT_AVAILABLE');
    }
  });

  test('explicit new-reassessment body is strict and the concept must exist', async () => {
    const bad = await ctx.req('POST', `${BASE}/learners/lc_x/reassessment/new`, { conceptId: 'c.w01.a', questionIds: ['P1#2'] });
    assert.equal(bad.status, 400);
    const unknown = await ctx.req('POST', `${BASE}/learners/lc_x/reassessment/new`, { conceptId: 'c.w99.z' });
    assert.equal(unknown.status, 404);
  });

  test('two learners stay isolated', async () => {
    const a = await practice('lc_iso_a');
    const b = await practice('lc_iso_b');
    assert.notEqual(a.reassessmentAssignment.reassessmentId, b.reassessmentAssignment.reassessmentId);
    const subA = await ctx.req('POST', `${BASE}/learners/lc_iso_a/reassessment`, {
      conceptId: 'c.w01.a',
      attempts: qids(a).map((questionId) => ({ questionId, correct: true })),
    });
    assert.equal(subA.status, 200);
    const bAfter = await practice('lc_iso_b');
    assert.equal(bAfter.reassessmentAssignment.reassessmentId, b.reassessmentAssignment.reassessmentId);
    assert.equal(bAfter.reassessmentAssignment.status, 'pending');
    const prB = await ctx.req('GET', `${BASE}/learners/lc_iso_b/progress`);
    assert.equal(prB.body.totals.attempts, 0);
    assert.equal(prB.body.totals.reassessmentsAssigned, 1);
    const prA = await ctx.req('GET', `${BASE}/learners/lc_iso_a/progress`);
    assert.equal(prA.body.totals.attempts, qids(a).length);
    await ctx.req('POST', `${BASE}/learners/lc_iso_a/generated-items`, { item: { ...goodItem(), source: 'AUTHORED' } });
    const genB = await ctx.req('GET', `${BASE}/learners/lc_iso_b/generated-items`);
    assert.equal(genB.body.items.length, 0);
  });

  test('labels follow stored provenance on create and on retrieval; a client cannot supply a label', async () => {
    const L = `${BASE}/learners/lc_labels/generated-items`;
    const ai = await ctx.req('POST', L, { item: goodItem() });
    assert.equal(ai.status, 201);
    assert.equal(ai.body.source, 'AI_GENERATED');
    assert.equal(ai.body.label, 'AI-generated practice item');
    const human = await ctx.req('POST', L, { item: { ...goodItem(), source: 'AUTHORED' } });
    assert.equal(human.status, 201);
    assert.equal(human.body.source, 'AUTHORED');
    assert.equal(human.body.label, 'Human-authored practice item');
    const spoof = await ctx.req('POST', L, { item: { ...goodItem(), source: 'AI_GENERATED', label: 'Human-authored practice item' } });
    assert.equal(spoof.status, 400);
    const badSource = await ctx.req('POST', L, { item: { ...goodItem(), source: 'PAST_PAPER' } });
    assert.equal(badSource.status, 400);
    const list = await ctx.req('GET', L);
    assert.equal(list.status, 200);
    assert.deepEqual(
      list.body.items.map((i) => [i.id, i.source, i.label]),
      [
        [ai.body.id, 'AI_GENERATED', 'AI-generated practice item'],
        [human.body.id, 'AUTHORED', 'Human-authored practice item'],
      ],
    );
  });
});
