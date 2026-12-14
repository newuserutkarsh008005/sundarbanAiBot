import { test } from 'node:test';
import assert from 'node:assert/strict';
import prismaClient from '@prisma/client';
import { extractSqlState, isIntegrityViolation, isPaperIdentityViolation } from '../src/modules/ingestion/db-errors.js';
import { createIngestionService } from '../src/modules/ingestion/ingestion.service.js';
import { AppError } from '../src/utils/AppError.js';
import { seededRepo, validPaper, silentLogger, FIXED_NOW } from './helpers/fakeIngestionRepo.js';

const { Prisma } = prismaClient;
const clientVersion = '6.19.3';

// ── Error objects reproducing the shapes captured from PostgreSQL 18.7 via Prisma 6.19.3 ──
const known = (code, meta, message) => new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion, meta });
const unknown = (message) => new Prisma.PrismaClientUnknownRequestError(message, { clientVersion });
const envelope = (call, code, pgMessage) =>
  unknown(
    `\nInvalid \`prisma.${call}()\` invocation:\n\n\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, ` +
      `kind: QueryError(PostgresError { code: "${code}", message: "${pgMessage}", severity: "ERROR", detail: Some("Failing row contains (...)"), column: None, hint: None }), transient: false })`,
  );

const CAPTURED = {
  'chk-marks': envelope('question.createMany', '23514', 'new row for relation \\"questions\\" violates check constraint \\"questions_marks_non_negative_chk\\"'),
  'chk-weight': envelope('questionTopic.createMany', '23514', 'new row for relation \\"question_topics\\" violates check constraint \\"question_topics_weight_range_chk\\"'),
  'chk-year': envelope('questionPaper.create', '23514', 'new row for relation \\"question_papers\\" violates check constraint \\"question_papers_academic_year_format_chk\\"'),
  'chk-total': envelope('questionPaper.create', '23514', 'new row for relation \\"question_papers\\" violates check constraint \\"question_papers_total_marks_positive_chk\\"'),
  'trg-subject': envelope('questionTopic.createMany', '23514', 'question_topics: topic 01a2 does not belong to the subject of question 01a3'),
  // With SET CONSTRAINTS ALL IMMEDIATE the deferred trigger surfaces from a raw statement:
  'trg-section': known('P2010', { code: '23514', message: 'ERROR: questions: question 01a4 has sub-questions in a different section' }, 'Raw query failed.'),
  'fk-section': known('P2003', { modelName: 'Question', constraint: 'questions_paper_id_section_id_fkey' }, 'Foreign key constraint violated on the constraint: `questions_paper_id_section_id_fkey`'),
  'fk-topic': known('P2003', { modelName: 'QuestionTopic', constraint: 'question_topics_topic_id_fkey' }, 'Foreign key constraint violated on the constraint: `question_topics_topic_id_fkey`'),
  'uq-section-position': known('P2002', { modelName: 'PaperSection', target: ['paper_id', 'position'] }, 'Unique constraint failed on the fields: (`paper_id`,`position`)'),
  'race-identity': known('P2002', { modelName: 'QuestionPaper', target: ['assessment_type_id', 'academic_year', 'term', 'variant'] }, 'Unique constraint failed on the fields: (...)'),
};

const EXPECTED = {
  'chk-marks': ['23514', 'prisma-engine-envelope'],
  'chk-weight': ['23514', 'prisma-engine-envelope'],
  'chk-year': ['23514', 'prisma-engine-envelope'],
  'chk-total': ['23514', 'prisma-engine-envelope'],
  'trg-subject': ['23514', 'prisma-engine-envelope'],
  'trg-section': ['23514', 'prisma-raw-meta'],
  'fk-section': ['23503', 'prisma-code'],
  'fk-topic': ['23503', 'prisma-code'],
  'uq-section-position': ['23505', 'prisma-code'],
  'race-identity': ['23505', 'prisma-code'],
};

test('every captured integrity violation yields its SQLSTATE from the expected source', () => {
  for (const [name, err] of Object.entries(CAPTURED)) {
    const [sqlState, source] = EXPECTED[name];
    assert.deepEqual(extractSqlState(err), { sqlState, source }, name);
    assert.equal(isIntegrityViolation(sqlState), true, name);
  }
});

test('captured shapes are real Prisma error classes with the observed own properties', () => {
  assert.equal(CAPTURED['chk-marks'].name, 'PrismaClientUnknownRequestError');
  assert.equal(CAPTURED['chk-marks'].code, undefined);
  assert.equal(CAPTURED['fk-section'].name, 'PrismaClientKnownRequestError');
  assert.equal(CAPTURED['fk-section'].code, 'P2003');
});

test('only the identity-index unique violation counts as a concurrent same-identity upload', () => {
  assert.equal(isPaperIdentityViolation(CAPTURED['race-identity']), true);
  assert.equal(isPaperIdentityViolation(known('P2002', { target: 'question_papers_identity_key' }, 'x')), true);
  assert.equal(isPaperIdentityViolation(CAPTURED['uq-section-position']), false);
  assert.equal(isPaperIdentityViolation(known('P2002', { modelName: 'QuestionPaper', target: ['ingestion_job_id'] }, 'x')), false);
  assert.equal(isPaperIdentityViolation(known('P2002', { modelName: 'QuestionPaper', target: ['assessment_type_id', 'academic_year', 'term'] }, 'x')), false);
  assert.equal(isPaperIdentityViolation(CAPTURED['fk-section']), false);
});

const NON_INTEGRITY = {
  'raw SQL division by zero (P2010 22012)': known('P2010', { code: '22012', message: 'ERROR: division by zero' }, 'Raw query failed.'),
  'raw SQL with no meta.code (P2010)': known('P2010', {}, 'Raw query failed.'),
  'raw SQL with malformed meta.code': known('P2010', { code: '2351' }, 'Raw query failed.'),
  'engine envelope with deadlock (40P01)': envelope('question.createMany', '40P01', 'deadlock detected'),
  'engine envelope with serialization failure (40001)': envelope('question.createMany', '40001', 'could not serialize access'),
  // Deferred trigger reported at COMMIT (what Prisma gives without SET CONSTRAINTS): no SQLSTATE anywhere.
  'commit-time trigger message without SQLSTATE': unknown('Error in connector: Error querying the database: ERROR: questions: question 01a4 has sub-questions in a different section'),
  'unknown error mentioning 23514 in prose': unknown('ERROR: new row violates check constraint (SQLSTATE 23514)'),
  'plain Error whose text looks like an integrity error': new Error('PostgresError { code: "23514", message: "violates check constraint" }'),
  'record not found (P2025)': known('P2025', {}, 'Record to update not found.'),
  'value too long (P2000)': known('P2000', {}, 'The provided value is too long.'),
  'non-object thrown value': 'boom',
  null: null,
};

test('unknown or non-integrity database errors are never integrity violations', () => {
  for (const [name, err] of Object.entries(NON_INTEGRITY)) {
    const db = extractSqlState(err);
    assert.equal(db !== null && isIntegrityViolation(db.sqlState), false, name);
  }
  assert.deepEqual(extractSqlState(NON_INTEGRITY['raw SQL division by zero (P2010 22012)']), { sqlState: '22012', source: 'prisma-raw-meta' });
  assert.equal(extractSqlState(NON_INTEGRITY['commit-time trigger message without SQLSTATE']), null);
  assert.equal(extractSqlState(NON_INTEGRITY['unknown error mentioning 23514 in prose']), null);
  assert.equal(extractSqlState(NON_INTEGRITY['plain Error whose text looks like an integrity error']), null);
});

// ── through the service: status codes, issue codes and response details ──

async function persistFailure(err) {
  const repo = seededRepo();
  repo.hooks.failPersistWith = err;
  const logged = [];
  const logger = { ...silentLogger, error: (message, meta) => logged.push({ message, meta }) };
  const service = createIngestionService({ repo, now: FIXED_NOW, logger });
  try {
    await service.ingestPaper(validPaper(), { requestId: 'r' });
  } catch (error) {
    assert.ok(error instanceof AppError);
    return { error, repo, log: logged.find((entry) => entry.message.startsWith('Paper persistence failed')) };
  }
  return assert.fail('expected rejection');
}

test('service: every captured integrity violation → 500 INTEGRITY_BACKSTOP, nothing stored, no DB text in response', async () => {
  for (const [name, err] of Object.entries(CAPTURED)) {
    if (name === 'race-identity') continue; // handled by the duplicate path, see below
    const { error, repo, log } = await persistFailure(err);
    assert.equal(error.statusCode, 500, name);
    assert.equal(error.code, 'INTEGRITY_BACKSTOP', name);
    assert.deepEqual(Object.keys(error.details), ['jobId'], name);
    assert.ok(!/constraint|PostgresError|questions:|SQL/i.test(`${error.message} ${JSON.stringify(error.details)}`), name);
    assert.equal(repo.state.papers.length, 0, name);
    const job = repo.state.jobs.get(error.details.jobId);
    assert.equal(job.status, 'FAILED', name);
    assert.equal(job.errors[0].code, 'INTEGRITY_BACKSTOP', name);
    assert.ok(!/constraint|PostgresError/i.test(JSON.stringify(job.errors)), name);
    assert.equal(log.meta.sqlState, EXPECTED[name][0], name);
    assert.equal(log.meta.sqlStateSource, EXPECTED[name][1], name);
  }
});

test('service: unknown and non-integrity errors → 500 INTERNAL_ERROR', async () => {
  for (const [name, err] of Object.entries(NON_INTEGRITY)) {
    if (err === null || typeof err !== 'object') continue; // the fake repo can only throw objects meaningfully
    const { error } = await persistFailure(err);
    assert.equal(error.statusCode, 500, name);
    assert.equal(error.code, 'INTERNAL_ERROR', name);
    assert.deepEqual(Object.keys(error.details), ['jobId'], name);
  }
});

test('service: timeouts and outages keep their own codes', async () => {
  assert.equal((await persistFailure(known('P2028', {}, 'Transaction already closed'))).error.code, 'TRANSACTION_TIMEOUT');
  assert.equal((await persistFailure(known('P1001', {}, "Can't reach database server"))).error.statusCode, 503);
});

test('service: a non-identity unique violation does not take the duplicate path', async () => {
  const repo = seededRepo();
  let identityLookups = 0;
  const original = repo.findPaperByIdentity;
  repo.findPaperByIdentity = async (...args) => {
    identityLookups += 1;
    return original(...args);
  };
  repo.hooks.failPersistWith = CAPTURED['uq-section-position'];
  const service = createIngestionService({ repo, now: FIXED_NOW, logger: silentLogger });
  const error = await service.ingestPaper(validPaper(), { requestId: 'r' }).catch((e) => e);
  assert.equal(error.code, 'INTEGRITY_BACKSTOP');
  assert.equal(identityLookups, 1, 'only the pre-check; no re-read after the failure');
});
