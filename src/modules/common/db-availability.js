import { AppError } from '../../utils/AppError.js';

/** Prisma error codes that mean "the database cannot be reached right now". */
export const DATABASE_DOWN_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028']);

export function isDatabaseUnavailable(err) {
  return (
    err?.name === 'PrismaClientInitializationError' ||
    err?.name === 'PrismaClientRustPanicError' ||
    DATABASE_DOWN_CODES.has(err?.code)
  );
}

export function storeUnavailable(code, message = 'The student database is unavailable. Try again shortly.') {
  return new AppError(503, code, message, undefined, { headers: { 'Retry-After': '5' } });
}

/**
 * Runs fn; maps "database unreachable" to a 503 with Retry-After. There is never an
 * in-memory fallback: a student's records live only in the database.
 */
export async function withStore(code, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (isDatabaseUnavailable(err)) throw storeUnavailable(code);
    throw err;
  }
}
