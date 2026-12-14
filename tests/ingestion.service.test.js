import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIngestionService } from '../src/modules/ingestion/ingestion.service.js';
import { AppError } from '../src/utils/AppError.js';
import { seededRepo, validPaper, silentLogger, FIXED_NOW } from './helpers/fakeIngestionRepo.js';

function setup() {
  const repo = seededRepo();
  const service = createIngestionService({ repo, now: FIXED_NOW, logger: silentLogger });
  return { repo, service };
}

async function rejects(promise) {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof AppError, `expected AppError, got ${err}`);
    return err;
  }
  assert.fail('expected rejection');
}

const rowCounts = (state) => ({
  papers: state.papers.length,
  sections: state.sections.length,
  questions: state.questions.length,
  questionTopics: state.questionTopics.length,
});

test('valid upload → 201 CREATED, all rows written, job SUCCEEDED, raw payload preserved exactly', async () => {
  const { repo, service } = setup();
  const body = validPaper();
  body.paper.metadata = { untouched: '  spaces kept  ' };
  const snapshot = structuredClone(body);

  const result = await service.ingestPaper(body, { requestId: 'req-1' });

  assert.equal(result.status, 201);
  assert.equal(result.body.outcome, 'CREATED');
  assert.deepEqual(rowCounts(repo.state), { papers: 1, sections: 2, questions: 6, questionTopics: 6 });
  assert.equal(result.body.summary.questionCount, 6);
  assert.equal(result.body.summary.leafQuestionCount, 5);
  assert.equal(result.body.summary.computedTotalMarks, '10.00');
  assert.equal(result.body.summary.repeatedQuestionCount, 0);
  assert.deepEqual(result.body.warnings, []);

  const job = repo.state.jobs.get(result.body.jobId);
  assert.equal(job.status, 'SUCCEEDED');
  assert.equal(job.requestId, 'req-1');
  assert.equal(job.sourceFilename, 'quiz1.json');
  assert.deepEqual(job.rawPayload, snapshot);
  assert.equal(repo.state.papers[0].ingestionJobId, result.body.jobId);
});

test('identical re-upload → 200 DUPLICATE, no new paper rows', async () => {
  const { repo, service } = setup();
  const first = await service.ingestPaper(validPaper());
  const second = await service.ingestPaper(validPaper());

  assert.equal(second.status, 200);
  assert.equal(second.body.outcome, 'DUPLICATE');
  assert.equal(second.body.existingPaperId, first.body.paper.id);
  assert.deepEqual(second.body.warnings, []);
  assert.equal(repo.state.papers.length, 1);
  assert.equal(repo.state.questions.length, 6);
  assert.equal(repo.state.jobs.get(second.body.jobId).status, 'DUPLICATE');
});

test('duplicate with different annotations → warning only; stored paper untouched', async () => {
  const { repo, service } = setup();
  await service.ingestPaper(validPaper());
  const before = structuredClone(repo.state);

  const changed = validPaper();
  changed.paper.title = 'Quiz One (corrected title)';
  changed.sections[0].questions[1].topics = ['sql'];
  changed.sections[0].questions[1].explanation = 'New explanation';
  const result = await service.ingestPaper(changed);

  assert.equal(result.body.outcome, 'DUPLICATE');
  const [warning] = result.body.warnings;
  assert.equal(warning.code, 'DUPLICATE_WITH_DIFFERENT_ANNOTATIONS');
  assert.deepEqual(
    warning.details.differences.map((d) => d.path).sort(),
    ['paper.title', 'questions[1].explanation', 'questions[1].topics'],
  );
  assert.deepEqual(repo.state.papers, before.papers);
  assert.deepEqual(repo.state.questions, before.questions);
  assert.deepEqual(repo.state.questionTopics, before.questionTopics);
});

test('same identity, different content → 409 PAPER_IDENTITY_CONFLICT, job FAILED, nothing written', async () => {
  const { repo, service } = setup();
  const first = await service.ingestPaper(validPaper());
  const different = validPaper();
  different.sections[0].questions[1].answer = { value: false };

  const err = await rejects(service.ingestPaper(different));
  assert.equal(err.statusCode, 409);
  assert.equal(err.code, 'PAPER_IDENTITY_CONFLICT');
  assert.equal(err.details.existingPaperId, first.body.paper.id);
  assert.equal(repo.state.papers.length, 1);
  const job = repo.state.jobs.get(err.details.jobId);
  assert.equal(job.status, 'FAILED');
  assert.equal(job.errors[0].code, 'PAPER_IDENTITY_CONFLICT');
});

test('same content under another identity → 201 with REPEATED_CONTENT and repeatedQuestionCount', async () => {
  const { service } = setup();
  const first = await service.ingestPaper(validPaper());
  const nextYear = validPaper();
  nextYear.paper.academicYear = '2024-25';
  nextYear.paper.examDate = '2024-09-15';

  const result = await service.ingestPaper(nextYear);
  assert.equal(result.status, 201);
  assert.equal(result.body.summary.repeatedQuestionCount, 6);
  const warning = result.body.warnings.find((w) => w.code === 'REPEATED_CONTENT');
  assert.deepEqual(warning.details.matchingPaperIds, [first.body.paper.id]);
});

test('validation errors → 422 with all issues, job FAILED, no paper rows', async () => {
  const { repo, service } = setup();
  const body = validPaper();
  body.subjectCode = 'NOPE';
  const err = await rejects(service.ingestPaper(body));
  assert.equal(err.statusCode, 422);
  assert.equal(err.code, 'INGESTION_VALIDATION_FAILED');
  assert.equal(err.details.errors[0].code, 'UNKNOWN_SUBJECT');
  assert.equal(repo.state.jobs.get(err.details.jobId).status, 'FAILED');
  assert.deepEqual(rowCounts(repo.state), { papers: 0, sections: 0, questions: 0, questionTopics: 0 });
});

test('reference checks: unknown assessment, unknown topic, inactive topic, ancestor overlap', async () => {
  const { service } = setup();
  const body = validPaper();
  body.assessmentCode = 'QUIZ_9';
  body.sections[0].questions[0].topics = ['nonexistent'];
  body.sections[0].questions[1].topics = ['legacy-topic'];
  body.sections[1].questions[0].subQuestions[0].topics = [
    { slug: 'normalization', weight: 0.5 },
    { slug: 'functional-dependencies', weight: 0.5 },
  ];
  const err = await rejects(service.ingestPaper(body));
  assert.deepEqual(err.details.errors.map((e) => e.code).sort(), ['TOPIC_ANCESTOR_OVERLAP', 'UNKNOWN_ASSESSMENT', 'UNKNOWN_TOPIC']);
  assert.deepEqual(err.details.warnings.map((w) => w.code), ['TOPIC_INACTIVE']);
});

test('shape errors still create a FAILED job holding the original payload', async () => {
  const { repo, service } = setup();
  const body = { schemaVersion: 2, hello: 'world' };
  const err = await rejects(service.ingestPaper(body));
  assert.equal(err.statusCode, 422);
  assert.ok(err.details.errors.every((e) => e.code === 'SCHEMA_VIOLATION'));
  assert.deepEqual(repo.state.jobs.get(err.details.jobId).rawPayload, body);
});

test('transaction failure → nothing written; P2028 → 503 TRANSACTION_TIMEOUT', async () => {
  const { repo, service } = setup();
  repo.hooks.failPersistWith = Object.assign(new Error('Transaction already closed'), { code: 'P2028' });
  const err = await rejects(service.ingestPaper(validPaper()));
  assert.equal(err.statusCode, 503);
  assert.equal(err.code, 'TRANSACTION_TIMEOUT');
  assert.deepEqual(rowCounts(repo.state), { papers: 0, sections: 0, questions: 0, questionTopics: 0 });
  assert.equal(repo.state.jobs.get(err.details.jobId).status, 'FAILED');
});

test('database trigger / CHECK firing → 500 INTEGRITY_BACKSTOP (SQLSTATE 23514 via raw-statement meta)', async () => {
  const { repo, service } = setup();
  repo.hooks.failPersistWith = Object.assign(new Error('Raw query failed.'), {
    name: 'PrismaClientKnownRequestError',
    code: 'P2010',
    meta: { code: '23514', message: 'ERROR: questions: question x has sub-questions in a different section' },
  });
  const err = await rejects(service.ingestPaper(validPaper()));
  assert.equal(err.statusCode, 500);
  assert.equal(err.code, 'INTEGRITY_BACKSTOP');
});

test('unexpected persistence error → 500 INTERNAL_ERROR without leaking the message', async () => {
  const { repo, service } = setup();
  repo.hooks.failPersistWith = new Error('connection to postgresql://secret@host failed');
  const err = await rejects(service.ingestPaper(validPaper()));
  assert.equal(err.statusCode, 500);
  assert.equal(err.code, 'INTERNAL_ERROR');
  assert.ok(!JSON.stringify(err.details).includes('secret'));
  assert.ok(!err.message.includes('secret'));
});

test('race: identity claimed concurrently → resolves to DUPLICATE via the unique index', async () => {
  const { repo, service } = setup();
  const other = createIngestionService({ repo, now: FIXED_NOW, logger: silentLogger });
  // Another upload of the same paper commits between our pre-check and our transaction.
  repo.hooks.beforePersist = async () => {
    repo.hooks.beforePersist = null;
    await other.ingestPaper(validPaper());
  };
  const result = await service.ingestPaper(validPaper());
  assert.equal(result.status, 200);
  assert.equal(result.body.outcome, 'DUPLICATE');
  assert.equal(repo.state.papers.length, 1);
});

test('dry run: predicts outcome, creates no job and no rows', async () => {
  const { repo, service } = setup();
  const dry = await service.ingestPaper(validPaper(), { dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.outcome, 'VALID');
  assert.equal(dry.body.predictedOutcome, 'CREATED');
  assert.equal(repo.state.jobs.size, 0);
  assert.equal(repo.state.papers.length, 0);

  await service.ingestPaper(validPaper());
  const dup = await service.ingestPaper(validPaper(), { dryRun: true });
  assert.equal(dup.body.predictedOutcome, 'DUPLICATE');

  const bad = validPaper();
  bad.paper.totalMarks = 99;
  const err = await rejects(service.ingestPaper(bad, { dryRun: true }));
  assert.equal(err.statusCode, 422);
  assert.equal(err.details.jobId, undefined);
  assert.equal(repo.state.jobs.size, 1);
});

test('getJob: report, optional payload, 404 for unknown and malformed ids, stale detection', async () => {
  const { repo, service } = setup();
  const created = await service.ingestPaper(validPaper());

  const job = await service.getJob(created.body.jobId);
  assert.equal(job.outcome, 'CREATED');
  assert.equal(job.paperId, created.body.paper.id);
  assert.equal(job.rawPayload, undefined);
  assert.equal(job.stale, false);
  assert.equal(job.summary.questionCount, 6);

  const withPayload = await service.getJob(created.body.jobId, { includePayload: true });
  assert.deepEqual(withPayload.rawPayload, validPaper());

  assert.equal((await rejects(service.getJob('not-a-uuid'))).statusCode, 404);
  assert.equal((await rejects(service.getJob('01900000-0000-7000-8000-00000000ffff'))).statusCode, 404);

  const stuckId = '01900000-0000-7000-8000-00000000abcd';
  await repo.createJob({ id: stuckId, status: 'PROCESSING', rawPayload: {}, startedAt: new Date('2026-12-11T23:50:00Z') });
  assert.equal((await service.getJob(stuckId)).stale, true);
});

test('no database configured → 503 DATABASE_UNAVAILABLE', async () => {
  const service = createIngestionService({ repo: null, logger: silentLogger });
  const err = await rejects(service.ingestPaper(validPaper()));
  assert.equal(err.statusCode, 503);
  assert.equal(err.code, 'DATABASE_UNAVAILABLE');
});

test('topic mapping source: defaults to SOURCE_FILE; MODEL/MANUAL are stored; unknown source → 422', async () => {
  const { repo, service } = setup();
  const body = validPaper();
  body.sections[0].questions[1].topics = [{ slug: 'keys', source: 'MODEL' }];
  body.sections[1].questions[1].topics = [{ slug: 'sql', weight: 1, source: 'MANUAL' }];
  const result = await service.ingestPaper(body);
  assert.equal(result.status, 201);
  const sources = repo.state.questionTopics.map((t) => t.source).sort();
  assert.deepEqual(sources, ['MANUAL', 'MODEL', 'SOURCE_FILE', 'SOURCE_FILE', 'SOURCE_FILE', 'SOURCE_FILE']);

  // MODEL → MANUAL on an identical paper is an annotation difference only; stored rows untouched.
  const before = structuredClone(repo.state.questionTopics);
  const approved = structuredClone(body);
  approved.sections[0].questions[1].topics = [{ slug: 'keys', source: 'MANUAL' }];
  const again = await service.ingestPaper(approved);
  assert.equal(again.body.outcome, 'DUPLICATE');
  assert.deepEqual(again.body.warnings[0].details.differences.map((d) => d.path), ['questions[1].topics']);
  assert.deepEqual(repo.state.questionTopics, before);

  const bad = validPaper();
  bad.paper.variant = 'other';
  bad.sections[0].questions[1].topics = [{ slug: 'keys', source: 'GUESS' }];
  const err = await rejects(service.ingestPaper(bad));
  assert.equal(err.statusCode, 422);
});
