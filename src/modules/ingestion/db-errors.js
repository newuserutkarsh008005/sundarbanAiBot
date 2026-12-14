/**
 * Classification of database errors raised while persisting a paper.
 *
 * What Prisma 6.19.3 (default Rust query engine) exposes — verified against
 * real errors from PostgreSQL 18.7 in tests/integration/ingestion.itest.js:
 *
 *   23505 unique       → PrismaClientKnownRequestError P2002, meta.modelName + meta.target
 *   23503 foreign key  → PrismaClientKnownRequestError P2003, meta.constraint
 *   23502 not null     → PrismaClientKnownRequestError P2011
 *   any error from a raw SQL statement
 *                      → PrismaClientKnownRequestError P2010, meta.code = SQLSTATE
 *   23514 CHECK / RAISE in a trigger, from create/createMany
 *                      → PrismaClientUnknownRequestError, NO code/meta/cause.
 *                        The SQLSTATE appears only in the engine's machine-generated
 *                        error envelope: `PostgresError { code: "23514", ... }`.
 *
 * Precedence: structured fields first (Prisma code → SQLSTATE, or P2010 meta.code).
 * The engine envelope is a documented fallback for the single unstructured case;
 * PostgreSQL's human-readable message text is never inspected. If no SQLSTATE
 * can be determined, the error is NOT treated as an integrity violation.
 *
 * The deferred same-section trigger normally fires at COMMIT, where Prisma reports
 * it with no SQLSTATE at all. ingestion.repository.js therefore runs
 * `SET CONSTRAINTS ALL IMMEDIATE` as raw SQL at the end of the transaction, so a
 * violation surfaces as P2010 with meta.code = '23514' instead.
 *
 * Prisma is pinned to an exact version; the envelope format is covered by unit
 * tests (captured shapes) and the integration suite, which fail on any change.
 */

/** Prisma error codes whose meaning is a single PostgreSQL SQLSTATE. */
const PRISMA_CODE_TO_SQLSTATE = Object.freeze({
  P2002: '23505', // unique_violation
  P2003: '23503', // foreign_key_violation
  P2004: '23000', // "A constraint failed on the database" (integrity_constraint_violation)
  P2011: '23502', // not_null_violation
});

const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
const ENGINE_ENVELOPE = /PostgresError\s*\{\s*code:\s*"([0-9A-Z]{5})"/;

export const PAPER_IDENTITY_COLUMNS = Object.freeze(['assessment_type_id', 'academic_year', 'term', 'variant']);
export const PAPER_IDENTITY_INDEX = 'question_papers_identity_key';

/**
 * @returns {{ sqlState: string, source: 'prisma-code' | 'prisma-raw-meta' | 'prisma-engine-envelope' } | null}
 */
export function extractSqlState(err) {
  if (!err || typeof err !== 'object') return null;

  if (typeof err.code === 'string') {
    if (err.code === 'P2010') {
      const raw = err.meta?.code;
      return typeof raw === 'string' && SQLSTATE_PATTERN.test(raw) ? { sqlState: raw, source: 'prisma-raw-meta' } : null;
    }
    const mapped = PRISMA_CODE_TO_SQLSTATE[err.code];
    if (mapped) return { sqlState: mapped, source: 'prisma-code' };
  }

  if (err.name === 'PrismaClientUnknownRequestError' && typeof err.message === 'string') {
    const match = ENGINE_ENVELOPE.exec(err.message);
    if (match) return { sqlState: match[1], source: 'prisma-engine-envelope' };
  }

  return null;
}

/** SQLSTATE class 23 = integrity constraint violation. */
export const isIntegrityViolation = (sqlState) => typeof sqlState === 'string' && sqlState.startsWith('23');

/** True only for a unique violation on question_papers' identity index (concurrent same-identity upload). */
export function isPaperIdentityViolation(err) {
  if (err?.code !== 'P2002') return false;
  const { modelName, target } = err.meta ?? {};
  if (modelName !== undefined && modelName !== 'QuestionPaper') return false;
  if (typeof target === 'string') return target === PAPER_IDENTITY_INDEX;
  if (!Array.isArray(target)) return false;
  return target.length === PAPER_IDENTITY_COLUMNS.length && PAPER_IDENTITY_COLUMNS.every((column) => target.includes(column));
}
