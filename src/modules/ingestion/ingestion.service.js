import { AppError } from '../../utils/AppError.js';
import { logger as defaultLogger } from '../../utils/logger.js';
import { uuidv7, UUID_PATTERN } from '../../utils/uuidv7.js';
import { IssueCollector } from './domain/issues.js';
import { hundredthsToDecimal } from './domain/normalize.js';
import { computeFingerprints } from './domain/fingerprint.js';
import { buildRows } from './domain/flatten.js';
import { forEachNode, treeStats } from './domain/tree.js';
import { annotationsFromStored, annotationsFromTree, diffAnnotations } from './domain/annotations.js';
import { validateStructure } from './validators/structure.js';
import { resolveReferences } from './validators/references.js';
import { validateRules } from './validators/rules.js';
import { extractSqlState, isIntegrityViolation, isPaperIdentityViolation } from './db-errors.js';

const STALE_AFTER_MS = 5 * 60 * 1000;
const DATABASE_DOWN_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017']);

const compact = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

function isDatabaseUnavailable(err) {
  return err?.name === 'PrismaClientInitializationError' || DATABASE_DOWN_CODES.has(err?.code);
}

/** Maps a persistence failure to an API error. Integrity is decided by SQLSTATE only (see db-errors.js). */
function classifyPersistError(err) {
  const db = extractSqlState(err);
  if (err?.code === 'P2028') {
    return { db, status: 503, code: 'TRANSACTION_TIMEOUT', message: 'The database transaction timed out; no paper records were written' };
  }
  if (isDatabaseUnavailable(err)) {
    return { db, status: 503, code: 'DATABASE_UNAVAILABLE', message: 'The database became unavailable; no paper records were written' };
  }
  if (db && isIntegrityViolation(db.sqlState)) {
    return {
      db,
      status: 500,
      code: 'INTEGRITY_BACKSTOP',
      message: 'A database integrity rule rejected the paper; no paper records were written',
    };
  }
  return { db, status: 500, code: 'INTERNAL_ERROR', message: 'The paper could not be stored; no paper records were written' };
}

function sourceFilenameOf(body) {
  const name = body?.source?.filename;
  if (typeof name !== 'string') return undefined;
  const trimmed = name.trim().slice(0, 255);
  return trimmed || undefined;
}

function outcomeOf(job) {
  switch (job.status) {
    case 'SUCCEEDED':
      return 'CREATED';
    case 'DUPLICATE':
      return 'DUPLICATE';
    case 'FAILED':
      return Array.isArray(job.errors) && job.errors.some((issue) => issue.code === 'PAPER_IDENTITY_CONFLICT') ? 'CONFLICT' : 'FAILED';
    default:
      return job.status;
  }
}

/**
 * Ingestion pipeline (see docs/ingestion-contract.md):
 *   job record (own write) → stage 1 shape → stage 2 references → stage 3 rules
 *   → fingerprints → duplicate / conflict / repeated-content decision
 *   → ONE transaction writing all paper rows and marking the job SUCCEEDED.
 * A failed upload never leaves paper, section, question or topic rows behind;
 * the job row is kept as the audit record of the attempt.
 *
 * @param {{ repo: object|null, newId?: () => string, now?: () => Date, logger?: object }} deps
 */
export function createIngestionService({ repo, newId = uuidv7, now = () => new Date(), logger = defaultLogger }) {
  function requireRepo() {
    if (!repo) throw new AppError(503, 'DATABASE_UNAVAILABLE', 'The database is not configured');
  }

  async function finish(ctx, status, { errors, summary } = {}) {
    if (!ctx.jobId) return;
    try {
      await repo.finishJob(
        ctx.jobId,
        compact({ status, errors, summary, assessmentTypeId: ctx.assessmentTypeId, finishedAt: now() }),
      );
    } catch (err) {
      logger.error('Could not finalize ingestion job; it will remain PROCESSING', { jobId: ctx.jobId, code: err?.code });
    }
  }

  async function ingestPaper(body, { requestId, dryRun = false } = {}) {
    requireRepo();
    const startedMs = Date.now();
    const ctx = { jobId: null, dryRun, requestId, startedMs, collector: new IssueCollector(), assessmentTypeId: undefined };

    if (!dryRun) {
      ctx.jobId = newId();
      try {
        await repo.createJob({
          id: ctx.jobId,
          status: 'PROCESSING',
          rawPayload: body, // original upload, stored exactly as received
          requestId,
          sourceFilename: sourceFilenameOf(body),
          startedAt: now(),
        });
      } catch (err) {
        logger.error('Could not create ingestion job', { requestId, code: err?.code ?? err?.name });
        throw new AppError(503, 'DATABASE_UNAVAILABLE', 'The ingestion job could not be recorded; the database is unavailable');
      }
    }

    try {
      return await runPipeline(body, ctx);
    } catch (err) {
      if (err instanceof AppError) throw err;
      const unavailable = isDatabaseUnavailable(err);
      logger.error('Ingestion failed unexpectedly', { jobId: ctx.jobId, requestId, code: err?.code, err });
      const code = unavailable ? 'DATABASE_UNAVAILABLE' : 'INTERNAL_ERROR';
      const message = unavailable
        ? 'The database became unavailable; no paper records were written'
        : 'The paper could not be ingested; no paper records were written';
      await finish(ctx, 'FAILED', { errors: [{ severity: 'error', code, path: '', message }] });
      throw new AppError(unavailable ? 503 : 500, code, message, ctx.jobId ? { jobId: ctx.jobId } : undefined);
    }
  }

  async function runPipeline(body, ctx) {
    const { collector } = ctx;

    const tree = validateStructure(body, collector);
    let references = { subject: null, assessmentType: null };
    let computedTotalMarks = null;
    if (tree) {
      references = await resolveReferences(tree, repo, collector);
      ({ computedTotalMarks } = validateRules(tree, collector, { today: now() }));
    }
    ctx.assessmentTypeId = references.assessmentType?.id;

    if (collector.hasErrors) return rejectInvalid(ctx);

    const fingerprint = computeFingerprints(tree);
    const identity = {
      assessmentTypeId: references.assessmentType.id,
      academicYear: tree.paper.academicYear,
      term: tree.paper.term,
      variant: tree.paper.variant,
    };

    const existing = await repo.findPaperByIdentity(identity);
    if (existing) return resolveExisting(existing, tree, fingerprint, ctx);

    const matchingPaperIds = await repo.findPaperIdsByFingerprint(fingerprint);
    if (matchingPaperIds.length > 0) {
      collector.warning(
        'REPEATED_CONTENT',
        'paper',
        `The same questions are already stored in ${matchingPaperIds.length} paper(s) with another identity; stored as repeated content`,
        { details: { matchingPaperIds } },
      );
    }

    const hashes = [];
    forEachNode(tree, (node) => hashes.push(node.contentHash));
    const existingHashes = await repo.findExistingContentHashes([...new Set(hashes)]);
    const repeatedQuestionCount = hashes.filter((hash) => existingHashes.has(hash)).length;

    const summary = {
      ...treeStats(tree),
      declaredTotalMarks: hundredthsToDecimal(tree.paper.totalMarks),
      computedTotalMarks: hundredthsToDecimal(computedTotalMarks),
      repeatedQuestionCount,
      contentFingerprint: fingerprint,
    };

    if (ctx.dryRun) {
      return { status: 200, body: { outcome: 'VALID', predictedOutcome: 'CREATED', summary, warnings: collector.warnings } };
    }

    const rows = buildRows(tree, { assessmentTypeId: identity.assessmentTypeId, jobId: ctx.jobId, fingerprint, newId });

    try {
      await repo.persistPaper({
        ...rows,
        job: {
          id: ctx.jobId,
          data: {
            status: 'SUCCEEDED',
            assessmentTypeId: identity.assessmentTypeId,
            summary: { ...summary, warnings: collector.warnings },
            finishedAt: now(),
          },
        },
      });
    } catch (err) {
      // Simultaneous upload of the same identity: the unique identity index decides.
      if (isPaperIdentityViolation(err)) {
        const raced = await repo.findPaperByIdentity(identity).catch(() => null);
        if (raced) return resolveExisting(raced, tree, fingerprint, ctx);
      }
      return rejectPersistFailure(err, ctx);
    }

    logger.info('Paper ingested', {
      jobId: ctx.jobId,
      requestId: ctx.requestId,
      paperId: rows.paper.id,
      questionCount: summary.questionCount,
      warningCount: collector.warnings.length,
      durationMs: Date.now() - ctx.startedMs,
    });

    return {
      status: 201,
      body: {
        jobId: ctx.jobId,
        status: 'SUCCEEDED',
        outcome: 'CREATED',
        paper: {
          id: rows.paper.id,
          subjectCode: tree.subjectCode,
          assessmentCode: tree.assessmentCode,
          academicYear: tree.paper.academicYear,
          term: tree.paper.term,
          variant: tree.paper.variant,
          examDate: tree.paper.examDateIso,
          examDatePrecision: tree.paper.examDatePrecision,
        },
        summary,
        warnings: collector.warnings,
      },
    };
  }

  async function resolveExisting(existing, tree, fingerprint, ctx) {
    const { collector } = ctx;

    if (existing.contentFingerprint === fingerprint) {
      const stored = await repo.loadPaperSnapshot(existing.id);
      const differences = stored ? diffAnnotations(annotationsFromTree(tree), annotationsFromStored(stored)) : [];
      if (differences.length > 0) {
        collector.warning(
          'DUPLICATE_WITH_DIFFERENT_ANNOTATIONS',
          'paper',
          'This paper is already stored; annotations in this upload differ and were NOT applied',
          { details: { existingPaperId: existing.id, differences } },
        );
      }

      if (ctx.dryRun) {
        return {
          status: 200,
          body: { outcome: 'VALID', predictedOutcome: 'DUPLICATE', existingPaperId: existing.id, warnings: collector.warnings },
        };
      }

      await finish(ctx, 'DUPLICATE', {
        summary: { existingPaperId: existing.id, contentFingerprint: fingerprint, warnings: collector.warnings },
      });
      logger.info('Duplicate upload; nothing stored', { jobId: ctx.jobId, requestId: ctx.requestId, existingPaperId: existing.id });
      return {
        status: 200,
        body: {
          jobId: ctx.jobId,
          status: 'DUPLICATE',
          outcome: 'DUPLICATE',
          existingPaperId: existing.id,
          warnings: collector.warnings,
        },
      };
    }

    collector.error(
      'PAPER_IDENTITY_CONFLICT',
      'paper',
      'A different paper is already stored with this identity (assessment type, academic year, term, variant)',
      { details: { existingPaperId: existing.id } },
    );

    if (ctx.dryRun) {
      return {
        status: 200,
        body: {
          outcome: 'VALID',
          predictedOutcome: 'CONFLICT',
          existingPaperId: existing.id,
          errors: collector.errors,
          warnings: collector.warnings,
        },
      };
    }

    await finish(ctx, 'FAILED', { errors: collector.errors, summary: { warnings: collector.warnings } });
    throw new AppError(409, 'PAPER_IDENTITY_CONFLICT', 'A different paper is already stored with this identity', {
      jobId: ctx.jobId,
      existingPaperId: existing.id,
    });
  }

  async function rejectInvalid(ctx) {
    const { collector } = ctx;
    await finish(ctx, 'FAILED', {
      errors: collector.errors,
      summary: compact({ warnings: collector.warnings, truncated: collector.truncated || undefined }),
    });
    throw new AppError(
      422,
      'INGESTION_VALIDATION_FAILED',
      `The paper failed validation with ${collector.errors.length} error(s); nothing was stored`,
      compact({
        jobId: ctx.jobId ?? undefined,
        errorCount: collector.errors.length,
        errors: collector.errors,
        warnings: collector.warnings,
        truncated: collector.truncated || undefined,
      }),
    );
  }

  async function rejectPersistFailure(err, ctx) {
    const { db, status, code, message } = classifyPersistError(err);
    logger.error('Paper persistence failed; transaction rolled back', {
      jobId: ctx.jobId,
      requestId: ctx.requestId,
      code,
      prismaCode: err?.code,
      sqlState: db?.sqlState,
      sqlStateSource: db?.source,
      err, // server logs only; never sent to the client
    });
    await finish(ctx, 'FAILED', {
      errors: [{ severity: 'error', code, path: '', message }],
      summary: { warnings: ctx.collector.warnings },
    });
    throw new AppError(status, code, message, { jobId: ctx.jobId });
  }

  async function getJob(jobId, { includePayload = false } = {}) {
    requireRepo();
    if (!UUID_PATTERN.test(jobId)) throw new AppError(404, 'NOT_FOUND', 'Ingestion job not found');

    const job = await repo.getJob(jobId, { includePayload });
    if (!job) throw new AppError(404, 'NOT_FOUND', 'Ingestion job not found');

    const { warnings = [], existingPaperId = null, ...summary } = job.summary ?? {};
    return {
      id: job.id,
      status: job.status,
      outcome: outcomeOf(job),
      paperId: job.paper?.id ?? null,
      existingPaperId,
      requestId: job.requestId ?? null,
      sourceFilename: job.sourceFilename ?? null,
      errors: job.errors ?? [],
      warnings,
      summary,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      stale: job.status === 'PROCESSING' && Boolean(job.startedAt) && now() - new Date(job.startedAt) > STALE_AFTER_MS,
      ...(includePayload && { rawPayload: job.rawPayload }),
    };
  }

  return { ingestPaper, getJob };
}
