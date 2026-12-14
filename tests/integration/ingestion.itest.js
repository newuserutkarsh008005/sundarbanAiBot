/**
 * Milestone 3 integration tests against the Neon DEV branch (never main).
 *
 *   npm run test:integration
 *
 * Safety:
 *  - Refuses to start unless the read-only Neon API guard confirms .env targets the
 *    non-default branch "dev-ingestion-test" (scripts/lib/neon-guard.js).
 *  - Every record created here is tagged with a per-run prefix (subject codes
 *    `ITEST_<run>*`, job request ids `itest-<run>-*`); cleanup deletes only those.
 *  - Pre-existing rows of every table are checksummed before and after the run
 *    and must be identical. Nothing is dropped, reset or migrated here.
 *  - Output never contains connection strings or hosts.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyNeonDevBranch, redact } from '../../scripts/lib/neon-guard.js';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
const envFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.env');
if (!existsSync(envFile)) {
  console.error('REFUSED: .env not found');
  process.exit(1);
}
process.loadEnvFile(envFile);

// ── Guard: must pass BEFORE any database client is created ──
let guard;
try {
  guard = await verifyNeonDevBranch();
} catch (err) {
  console.error(`REFUSED: ${redact(err.message)}`);
  process.exit(1);
}
console.log(
  `# target: Neon branch "${guard.branchName}" (default: ${guard.isDefault}), database "${guard.database}"` +
    (guard.explicitlyAuthorized ? ' — protected branch, explicitly authorized' : ''),
);

const { getPrisma, disconnectDatabase } = await import('../../src/config/database.js');
const { createIngestionRepository } = await import('../../src/modules/ingestion/ingestion.repository.js');
const { createIngestionService } = await import('../../src/modules/ingestion/ingestion.service.js');
const { importCatalog } = await import('../../src/modules/catalog/catalog.import.js');
const { CatalogSchema } = await import('../../src/modules/catalog/catalog.schema.js');
const { createApp } = await import('../../src/app.js');
const { AppError } = await import('../../src/utils/AppError.js');
const { validPaper } = await import('../helpers/fakeIngestionRepo.js');

const prisma = getPrisma();
assert.ok(prisma, 'DATABASE_URL must be configured');

const RUN = `ITEST_${Date.now().toString(36).toUpperCase()}`; // e.g. ITEST_MJ3K2L1A
const REQ = `itest-${RUN.slice(6).toLowerCase()}`;
const SUBJECT = RUN;
const OTHER_SUBJECT = `${RUN}_B`;
const CATALOG_SUBJECT = `${RUN}_CAT`;
let reqSeq = 0;
const nextReq = () => `${REQ}-${(reqSeq += 1)}`;
console.log(`# run id: ${RUN}`);

const TABLES = [
  'subjects',
  'assessment_types',
  'syllabus_topics',
  'question_papers',
  'paper_sections',
  'questions',
  'question_topics',
  'ingestion_jobs',
];

/** count + md5 of every row of every table (fixed whitelist of table names). */
async function snapshotAll() {
  const out = {};
  for (const table of TABLES) {
    const [row] = await prisma.$queryRawUnsafe(
      `SELECT count(*)::int AS n, md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS h FROM "${table}" t`,
    );
    out[table] = { rows: row.n, md5: row.h };
  }
  return out;
}

const captured = [];
const capturingLogger = {
  info() {},
  warn() {},
  debug() {},
  error(message, meta = {}) {
    captured.push({
      message,
      code: meta.code,
      prismaCode: meta.prismaCode,
      sqlState: meta.sqlState,
      sqlStateSource: meta.sqlStateSource,
      detail: meta.err ? redact(meta.err.message ?? '').slice(0, 200) : undefined,
    });
  },
};

const repo = createIngestionRepository(prisma);
const service = createIngestionService({ repo, logger: capturingLogger });

function paper(overrides = {}) {
  const body = validPaper();
  body.subjectCode = SUBJECT;
  Object.assign(body.paper, overrides);
  return body;
}

async function expectAppError(promise) {
  try {
    await promise;
  } catch (err) {
    if (err instanceof AppError) return err;
    throw err;
  }
  return assert.fail('expected an AppError');
}

const papersWithVariant = (variant) =>
  prisma.questionPaper.count({ where: { variant, assessmentType: { subject: { code: SUBJECT } } } });

// ── cleanup (only this run's records) ──
async function cleanup() {
  const subjects = await prisma.subject.findMany({ where: { code: { startsWith: RUN } }, select: { id: true } });
  const subjectIds = subjects.map((s) => s.id);
  const removed = {};
  removed.papers = (
    await prisma.questionPaper.deleteMany({
      where: { OR: [{ assessmentType: { subjectId: { in: subjectIds } } }, { ingestionJob: { requestId: { startsWith: REQ } } }] },
    })
  ).count; // cascades sections, questions, question_topics
  removed.jobs = (await prisma.ingestionJob.deleteMany({ where: { requestId: { startsWith: REQ } } })).count;
  removed.topics = 0;
  for (let i = 0; i < 20; i += 1) {
    const { count } = await prisma.syllabusTopic.deleteMany({ where: { subjectId: { in: subjectIds }, children: { none: {} } } });
    removed.topics += count;
    if (count === 0) break;
  }
  removed.assessmentTypes = (await prisma.assessmentType.deleteMany({ where: { subjectId: { in: subjectIds } } })).count;
  removed.subjects = (await prisma.subject.deleteMany({ where: { id: { in: subjectIds } } })).count;
  return removed;
}

let baseline;
let cleanedUp = false;

after(async () => {
  try {
    if (!cleanedUp) console.log('# safety cleanup:', JSON.stringify(await cleanup()));
  } finally {
    await disconnectDatabase();
  }
});

// ─────────────────────────────────────────────────────────────────────────────

test('00 baseline: migration objects present; snapshot pre-existing rows', async () => {
  const [checks] = await prisma.$queryRaw`
    SELECT count(*)::int AS n FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE n.nspname = 'public' AND c.contype = 'c' AND c.conname LIKE '%\_chk'`;
  const triggers = await prisma.$queryRaw`
    SELECT tgname, tgdeferrable, tginitdeferred FROM pg_trigger
    WHERE tgname IN ('question_topics_same_subject_trg', 'questions_same_section_as_parent_trg') ORDER BY tgname`;
  assert.equal(checks.n, 8, 'expected the 8 CHECK constraints');
  assert.deepEqual(
    triggers.map((t) => [t.tgname, t.tgdeferrable, t.tginitdeferred]),
    [
      ['question_topics_same_subject_trg', false, false],
      ['questions_same_section_as_parent_trg', true, true],
    ],
  );
  baseline = await snapshotAll();
  console.log('# pre-existing rows:', JSON.stringify(Object.fromEntries(Object.entries(baseline).map(([t, v]) => [t, v.rows]))));
});

test('01 catalog import: create, idempotent re-import, differences not applied, existing records preserved', async () => {
  const catalog = {
    schemaVersion: 1,
    subject: { code: CATALOG_SUBJECT, name: 'Integration Catalog' },
    assessmentTypes: [{ code: 'QUIZ_1', name: 'Quiz 1', kind: 'QUIZ', sequence: 1 }],
    topics: [
      { slug: 'normalization', name: 'Normalization', children: [{ slug: 'normal-forms', name: 'Normal Forms' }] },
      { slug: 'sql', name: 'SQL' },
    ],
  };
  const first = await importCatalog(prisma, CatalogSchema.parse(catalog));
  assert.deepEqual(first.counts.created, { subject: 1, assessmentTypes: 1, topics: 3 });

  const second = await importCatalog(prisma, CatalogSchema.parse(catalog));
  assert.deepEqual(second.counts.created, { subject: 0, assessmentTypes: 0, topics: 0 });
  assert.deepEqual(second.differences, []);
  assert.equal(second.counts.unchanged, 5);

  // A record that exists in the DB but not in the file (e.g. added earlier by hand).
  const subject = await prisma.subject.findUnique({ where: { code: CATALOG_SUBJECT } });
  await prisma.syllabusTopic.create({ data: { id: crypto.randomUUID(), subjectId: subject.id, slug: 'manual-extra', name: 'Manual', position: 9 } });

  const readRows = async () => ({
    subject: await prisma.subject.findUnique({ where: { id: subject.id } }),
    types: await prisma.assessmentType.findMany({ where: { subjectId: subject.id }, orderBy: { code: 'asc' } }),
    topics: await prisma.syllabusTopic.findMany({ where: { subjectId: subject.id }, orderBy: { slug: 'asc' } }),
  });
  const before = await readRows();

  const edited = structuredClone(catalog);
  edited.subject.name = 'Renamed In File';
  edited.assessmentTypes[0].kind = 'OTHER';
  edited.topics[0].children[0].name = 'Normal Forms (renamed)';
  edited.topics[0].children.push({ slug: 'bcnf', name: 'BCNF' });
  edited.topics.splice(1, 1); // "sql" no longer in the file

  const dry = await importCatalog(prisma, CatalogSchema.parse(edited), { dryRun: true });
  assert.equal(dry.counts.created.topics, 1);
  assert.deepEqual(await readRows(), before, 'dry run must not write');

  const third = await importCatalog(prisma, CatalogSchema.parse(edited));
  assert.deepEqual(third.counts.created, { subject: 0, assessmentTypes: 0, topics: 1 });
  assert.deepEqual(third.differences.map((d) => `${d.record}.${d.field}`).sort(), [
    'assessment type QUIZ_1.kind',
    'subject ' + CATALOG_SUBJECT + '.name',
    'topic normal-forms.name',
  ]);

  const afterRows = await readRows();
  assert.deepEqual(afterRows.subject, before.subject, 'subject unchanged (incl. updated_at)');
  assert.deepEqual(afterRows.types, before.types, 'assessment types unchanged');
  const bcnf = afterRows.topics.find((t) => t.slug === 'bcnf');
  assert.deepEqual(afterRows.topics.filter((t) => t.slug !== 'bcnf'), before.topics, 'existing topics unchanged; manual-extra and sql kept');
  assert.equal(bcnf.parentId, before.topics.find((t) => t.slug === 'normalization').id);

  // Catalogs for the ingestion tests.
  await importCatalog(prisma, CatalogSchema.parse({
    schemaVersion: 1,
    subject: { code: SUBJECT, name: 'Integration Subject' },
    assessmentTypes: [{ code: 'QUIZ_1', name: 'Quiz 1', kind: 'QUIZ' }],
    topics: [
      { slug: 'normalization', name: 'Normalization', children: [
        { slug: 'normal-forms', name: 'Normal Forms' },
        { slug: 'functional-dependencies', name: 'Functional Dependencies' },
      ] },
      { slug: 'keys', name: 'Keys' },
      { slug: 'sql', name: 'SQL' },
      { slug: 'legacy-topic', name: 'Legacy', isActive: false },
    ],
  }));
  await importCatalog(prisma, CatalogSchema.parse({
    schemaVersion: 1,
    subject: { code: OTHER_SUBJECT, name: 'Other Subject' },
    topics: [{ slug: 'foreign-topic', name: 'Foreign' }],
  }));
});

let createdPaperId;
let createdBody;

test('02 successful ingestion: 201, all rows written correctly, job SUCCEEDED, raw payload preserved', async () => {
  createdBody = paper();
  createdBody.paper.metadata = { note: 'integration test', spaces: '  kept  ' };
  const sent = structuredClone(createdBody);
  const result = await service.ingestPaper(createdBody, { requestId: nextReq() });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  createdPaperId = result.body.paper.id;

  const stored = await prisma.questionPaper.findUnique({
    where: { id: createdPaperId },
    include: {
      sections: { orderBy: { position: 'asc' } },
      questions: { orderBy: { position: 'asc' }, include: { topics: true } },
      ingestionJob: true,
    },
  });
  assert.equal(stored.totalMarks.toFixed(2), '10.00');
  assert.equal(stored.examDate.toISOString().slice(0, 10), '2025-09-15');
  assert.equal(stored.examDatePrecision, 'DAY');
  assert.equal(stored.contentFingerprint, result.body.summary.contentFingerprint);
  assert.deepEqual(stored.sections.map((s) => [s.label, s.position, s.requiredAttempts]), [['A', 1, null], ['B', 2, 1]]);
  assert.deepEqual(stored.questions.map((q) => q.number), ['1', '2', '3', '3(a)', '3(b)', '4']);
  assert.deepEqual(stored.questions.map((q) => q.position), [1, 2, 3, 4, 5, 6]);
  const parent = stored.questions.find((q) => q.number === '3');
  for (const child of stored.questions.filter((q) => q.parentId === parent.id)) assert.equal(child.sectionId, parent.sectionId);
  assert.equal(stored.questions.flatMap((q) => q.topics).length, 6);
  assert.deepEqual(stored.questions.find((q) => q.number === '3(a)').topics.map((t) => t.weight.toFixed(3)).sort(), ['0.500', '0.500']);
  assert.deepEqual(stored.questions[0].answer, { keys: ['B'] });
  assert.equal(stored.ingestionJob.status, 'SUCCEEDED');
  assert.deepEqual(stored.ingestionJob.rawPayload, sent);
  assert.ok(stored.ingestionJob.finishedAt);

  const job = await service.getJob(result.body.jobId, { includePayload: true });
  assert.equal(job.outcome, 'CREATED');
  assert.equal(job.paperId, createdPaperId);
  assert.deepEqual(job.rawPayload, sent);
});

test('03 invalid paper: 422 with issues, job FAILED, no paper rows', async () => {
  const body = paper({ variant: 'invalid', totalMarks: 12 });
  body.sections[0].questions[0].topics = ['no-such-topic'];
  const err = await expectAppError(service.ingestPaper(body, { requestId: nextReq() }));
  assert.equal(err.statusCode, 422);
  assert.deepEqual(err.details.errors.map((e) => e.code).sort(), ['TOTAL_MARKS_MISMATCH', 'UNKNOWN_TOPIC']);
  const job = await prisma.ingestionJob.findUnique({ where: { id: err.details.jobId }, include: { paper: true } });
  assert.equal(job.status, 'FAILED');
  assert.equal(job.paper, null);
  assert.equal(await papersWithVariant('invalid'), 0);

  const shapeBody = { schemaVersion: 2, junk: true };
  const shapeErr = await expectAppError(service.ingestPaper(shapeBody, { requestId: nextReq() }));
  assert.equal(shapeErr.statusCode, 422);
  const shapeJob = await prisma.ingestionJob.findUnique({ where: { id: shapeErr.details.jobId } });
  assert.deepEqual(shapeJob.rawPayload, shapeBody);
});

test('04 dry run: predicts outcomes, writes no job and no rows', async () => {
  const before = await snapshotAll();
  const created = await service.ingestPaper(paper({ variant: 'dry' }), { requestId: nextReq(), dryRun: true });
  assert.equal(created.body.predictedOutcome, 'CREATED');
  const dup = await service.ingestPaper(paper(), { requestId: nextReq(), dryRun: true });
  assert.equal(dup.body.predictedOutcome, 'DUPLICATE');
  assert.equal(dup.body.existingPaperId, createdPaperId);
  const conflictBody = paper();
  conflictBody.sections[0].questions[1].answer = { value: false };
  const conflict = await service.ingestPaper(conflictBody, { requestId: nextReq(), dryRun: true });
  assert.equal(conflict.body.predictedOutcome, 'CONFLICT');
  assert.deepEqual(await snapshotAll(), before, 'database unchanged by dry runs');
});

test('05 duplicate upload: 200 DUPLICATE, no new rows; differing annotations warned, not applied', async () => {
  const before = await snapshotAll();
  const same = await service.ingestPaper(structuredClone(createdBody), { requestId: nextReq() });
  assert.equal(same.status, 200);
  assert.equal(same.body.outcome, 'DUPLICATE');
  assert.equal(same.body.existingPaperId, createdPaperId);
  assert.deepEqual(same.body.warnings, [], 'stored annotations must round-trip exactly');

  const annotated = structuredClone(createdBody);
  annotated.paper.title = 'Changed title';
  annotated.sections[0].questions[1].topics = ['sql'];
  const diff = await service.ingestPaper(annotated, { requestId: nextReq() });
  assert.equal(diff.body.outcome, 'DUPLICATE');
  assert.equal(diff.body.warnings[0].code, 'DUPLICATE_WITH_DIFFERENT_ANNOTATIONS');
  assert.deepEqual(diff.body.warnings[0].details.differences.map((d) => d.path).sort(), ['paper.title', 'questions[1].topics']);

  const after = await snapshotAll();
  for (const table of TABLES.filter((t) => t !== 'ingestion_jobs')) assert.deepEqual(after[table], before[table], `${table} unchanged`);
  assert.equal(after.ingestion_jobs.rows, before.ingestion_jobs.rows + 2, 'only two DUPLICATE job rows added');
  assert.equal((await prisma.questionPaper.findUnique({ where: { id: createdPaperId } })).title, 'Quiz 1');
});

test('06 identity conflict: 409, job FAILED, stored paper untouched', async () => {
  const body = paper();
  body.sections[0].questions[1].answer = { value: false };
  const before = await prisma.questionPaper.findUnique({ where: { id: createdPaperId }, include: { questions: true } });
  const err = await expectAppError(service.ingestPaper(body, { requestId: nextReq() }));
  assert.equal(err.statusCode, 409);
  assert.equal(err.details.existingPaperId, createdPaperId);
  const job = await prisma.ingestionJob.findUnique({ where: { id: err.details.jobId } });
  assert.equal(job.status, 'FAILED');
  assert.equal(job.errors[0].code, 'PAPER_IDENTITY_CONFLICT');
  assert.deepEqual(await prisma.questionPaper.findUnique({ where: { id: createdPaperId }, include: { questions: true } }), before);
});

test('07 repeated content: new identity, same content → 201 with REPEATED_CONTENT', async () => {
  const result = await service.ingestPaper(paper({ academicYear: '2024-25', examDate: '2024-09-15' }), { requestId: nextReq() });
  assert.equal(result.status, 201);
  const warning = result.body.warnings.find((w) => w.code === 'REPEATED_CONTENT');
  assert.ok(warning);
  assert.ok(warning.details.matchingPaperIds.includes(createdPaperId));
  assert.equal(result.body.summary.repeatedQuestionCount, 6);
  assert.equal(await prisma.questionPaper.count({ where: { contentFingerprint: result.body.summary.contentFingerprint } }), 2);
});

/** Prisma proxy whose interactive transaction throws at `model.op` (after earlier writes ran). */
function prismaFailingAt(model, op) {
  const wrapTx = (tx) =>
    new Proxy(tx, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop !== model) return typeof value === 'function' ? value.bind(target) : value;
        return new Proxy(value, {
          get(delegate, method) {
            if (method === op) return async () => { throw new Error('INTENTIONAL_TEST_FAILURE'); };
            const fn = Reflect.get(delegate, method);
            return typeof fn === 'function' ? fn.bind(delegate) : fn;
          },
        });
      },
    });
  return new Proxy(prisma, {
    get(target, prop) {
      if (prop === '$transaction') return (fn, options) => target.$transaction((tx) => fn(wrapTx(tx)), options);
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test('08 transaction rollback: failure after paper/sections/questions inserted leaves no partial rows', async () => {
  const before = await snapshotAll();
  const failing = createIngestionService({ repo: createIngestionRepository(prismaFailingAt('questionTopic', 'createMany')), logger: capturingLogger });
  const err = await expectAppError(failing.ingestPaper(paper({ variant: 'rollback' }), { requestId: nextReq() }));
  assert.equal(err.statusCode, 500);
  assert.equal(err.code, 'INTERNAL_ERROR');
  assert.equal(await papersWithVariant('rollback'), 0);
  const after = await snapshotAll();
  for (const table of TABLES.filter((t) => t !== 'ingestion_jobs')) assert.deepEqual(after[table], before[table], `${table} unchanged`);
  const job = await prisma.ingestionJob.findUnique({ where: { id: err.details.jobId } });
  assert.equal(job.status, 'FAILED');
});

/** Structural description of a raw database error (for verifying what Prisma exposes). Synthetic test data only. */
function describeDbError(err) {
  const meta = err?.meta ? JSON.parse(redact(JSON.stringify(err.meta))) : null;
  return {
    class: err?.constructor?.name,
    code: err?.code ?? null,
    meta,
    ownKeys: Object.getOwnPropertyNames(err ?? {}).filter((key) => key !== 'stack').sort(),
    cause: err?.cause === undefined ? null : err.cause?.constructor?.name ?? typeof err.cause,
    messageHead: redact(String(err?.message ?? '')).replace(/\s+/g, ' ').slice(0, 360),
  };
}
const rawErrors = [];

/** Repo whose persistPaper corrupts rows the validator accepted, so the DATABASE must reject them. */
function corruptingService(mutate, variant) {
  const realRepo = createIngestionRepository(prisma);
  return createIngestionService({
    repo: {
      ...realRepo,
      persistPaper: async (rows) => {
        await mutate(rows);
        try {
          return await realRepo.persistPaper(rows);
        } catch (err) {
          rawErrors.push({ variant, ...describeDbError(err) });
          throw err;
        }
      },
    },
    logger: capturingLogger,
  });
}

const backstopCases = [
  ['CHECK questions_marks_non_negative_chk', 'chk-marks', ['23514', 'prisma-engine-envelope'], (rows) => { rows.questionLevels[0][0].marks = '-1.00'; }],
  ['CHECK question_topics_weight_range_chk', 'chk-weight', ['23514', 'prisma-engine-envelope'], (rows) => { rows.topics[0].weight = '0.000'; }],
  ['CHECK question_papers_academic_year_format_chk', 'chk-year', ['23514', 'prisma-engine-envelope'], (rows) => { rows.paper.academicYear = '25/26'; }],
  ['CHECK question_papers_total_marks_positive_chk', 'chk-total', ['23514', 'prisma-engine-envelope'], (rows) => { rows.paper.totalMarks = '0.00'; }],
  ['TRIGGER question_topics_same_subject_trg (topic of another subject)', 'trg-subject', ['23514', 'prisma-engine-envelope'], async (rows) => {
    const foreign = await prisma.syllabusTopic.findFirst({ where: { subject: { code: OTHER_SUBJECT } } });
    rows.topics[0].topicId = foreign.id;
  }],
  ['DEFERRED TRIGGER questions_same_section_as_parent_trg (fires at COMMIT)', 'trg-section', ['23514', 'prisma-raw-meta'], (rows) => {
    const sectionA = rows.sections[0].id;
    const child = rows.questionLevels[1][0]; // sub-question of Q3 (section B)
    child.sectionId = sectionA;
  }],
  ['COMPOSITE FK questions(paper_id, section_id) → section of another paper', 'fk-section', ['23503', 'prisma-code'], async (rows) => {
    const otherSection = await prisma.paperSection.findFirst({ where: { paperId: createdPaperId } });
    rows.questionLevels[0][0].sectionId = otherSection.id;
  }],
  ['UNIQUE paper_sections_paper_id_position_key (23505, not the identity index)', 'uq-section-position', ['23505', 'prisma-code'], (rows) => {
    rows.sections[1].position = rows.sections[0].position;
  }],
  ['FK question_topics.topic_id → non-existent topic (23503)', 'fk-topic', ['23503', 'prisma-code'], (rows) => {
    rows.topics[0].topicId = '01900000-0000-7000-8000-0000000dead0';
  }],
];

for (const [label, variant, [expectedSqlState, expectedSource], mutate] of backstopCases) {
  test(`09 database backstop — ${label} → rolled back, classified`, async () => {
    const before = await snapshotAll();
    captured.length = 0;
    const err = await expectAppError(corruptingService(mutate, variant).ingestPaper(paper({ variant }), { requestId: nextReq() }));
    const log = captured.find((entry) => entry.message.startsWith('Paper persistence failed'));
    console.log(
      `#   ${variant}: HTTP ${err.statusCode} ${err.code}; prisma code ${log?.prismaCode ?? '(none)'}; ` +
        `SQLSTATE ${log?.sqlState ?? '(none)'} via ${log?.sqlStateSource ?? '(none)'}`,
    );
    if (err.code !== 'INTEGRITY_BACKSTOP') console.log(`#   ${variant} detail: ${log?.detail}`);
    assert.equal(err.code, 'INTEGRITY_BACKSTOP');
    assert.equal(err.statusCode, 500);
    assert.equal(log?.sqlState, expectedSqlState, 'SQLSTATE from a structured field / engine envelope');
    assert.equal(log?.sqlStateSource, expectedSource);
    assert.deepEqual(Object.keys(err.details), ['jobId'], 'no database text in the response');
    assert.equal(await papersWithVariant(variant), 0);
    const after = await snapshotAll();
    for (const table of TABLES.filter((t) => t !== 'ingestion_jobs')) assert.deepEqual(after[table], before[table], `${table} unchanged`);
    assert.equal((await prisma.ingestionJob.findUnique({ where: { id: err.details.jobId } })).status, 'FAILED');
  });
}

test('10 concurrent identical uploads: exactly one paper, the rest DUPLICATE', async () => {
  let uniqueViolations = 0;
  const realRepo = createIngestionRepository(prisma);
  const countingRepo = {
    ...realRepo,
    persistPaper: async (rows) => {
      try {
        return await realRepo.persistPaper(rows);
      } catch (err) {
        if (err?.code === 'P2002') uniqueViolations += 1;
        rawErrors.push({ variant: 'race-identity', ...describeDbError(err) });
        throw err;
      }
    },
  };
  const racer = createIngestionService({ repo: countingRepo, logger: capturingLogger });
  const N = 6;
  const results = await Promise.allSettled(Array.from({ length: N }, () => racer.ingestPaper(paper({ variant: 'race' }), { requestId: nextReq() })));
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.deepEqual(rejected.map((r) => `${r.reason?.code}`), [], 'no upload may fail');
  const statuses = results.map((r) => r.value.status).sort();
  console.log(`#   ${N} parallel uploads → statuses ${statuses.join(',')}; unique-index races resolved: ${uniqueViolations}`);
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 201]);
  const ids = new Set(results.map((r) => r.value.body.paper?.id ?? r.value.body.existingPaperId));
  assert.equal(ids.size, 1);
  assert.equal(await papersWithVariant('race'), 1);
});

test('11 concurrent conflicting uploads: one 201, one 409', async () => {
  const a = paper({ variant: 'race-conflict' });
  const b = paper({ variant: 'race-conflict' });
  b.sections[0].questions[1].answer = { value: false };
  const results = await Promise.allSettled([a, b].map((body) => service.ingestPaper(body, { requestId: nextReq() })));
  const outcome = results.map((r) => (r.status === 'fulfilled' ? r.value.status : r.reason.statusCode)).sort();
  assert.deepEqual(outcome, [201, 409]);
  assert.equal(await papersWithVariant('race-conflict'), 1);
});

test('12 HTTP end-to-end with x-ingestion-key against the real database', async () => {
  const key = `itest-key-${RUN}`; // test-only value, not the configured secret
  const server = createApp({ ingestionService: service, ingestionApiKey: key }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/v1/ingestion`;
  try {
    const body = paper({ variant: 'http' });
    const unauth = await fetch(`${base}/papers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(unauth.status, 401);
    const res = await fetch(`${base}/papers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ingestion-key': key, 'x-request-id': nextReq() },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 201);
    const { jobId } = await res.json();
    const job = await (await fetch(`${base}/jobs/${jobId}?includePayload=true`, { headers: { 'x-ingestion-key': key } })).json();
    assert.equal(job.status, 'SUCCEEDED');
    assert.deepEqual(job.rawPayload, body);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('98 raw database error shapes (diagnostic)', () => {
  const seen = new Set();
  for (const entry of rawErrors) {
    if (seen.has(entry.variant)) continue;
    seen.add(entry.variant);
    console.log(`# RAW ${JSON.stringify(entry)}`);
  }
});

test('99 cleanup: remove only this run\'s records; pre-existing rows identical to baseline', async () => {
  const removed = await cleanup();
  cleanedUp = true;
  console.log('# removed:', JSON.stringify(removed));
  const remaining = {
    subjects: await prisma.subject.count({ where: { code: { startsWith: 'ITEST_' } } }),
    jobs: await prisma.ingestionJob.count({ where: { requestId: { startsWith: 'itest-' } } }),
  };
  console.log('# remaining test-tagged rows:', JSON.stringify(remaining));
  assert.deepEqual(remaining, { subjects: 0, jobs: 0 });
  const final = await snapshotAll();
  assert.deepEqual(final, baseline, 'every table identical (count + md5) to the pre-run baseline');
  console.log('# post-cleanup snapshot equals baseline for all 8 tables');
});
