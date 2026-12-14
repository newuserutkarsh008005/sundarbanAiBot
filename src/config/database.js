import { PrismaClient } from '@prisma/client';
import { config } from './env.js';
import { logger } from '../utils/logger.js';

const HEALTH_CHECK_TIMEOUT_MS = 2_000;

let prisma = null;

/**
 * Returns the process-wide PrismaClient, creating it on first use.
 * Returns null when DATABASE_URL is not configured, so the server can still
 * run (and report the database as "not_configured") without a database.
 * Prisma connects lazily on the first query; no connection is opened here.
 */
export function getPrisma() {
  if (!config.databaseUrl) return null;
  if (prisma) return prisma;

  prisma = new PrismaClient({
    datasourceUrl: config.databaseUrl,
    log: [
      { emit: 'event', level: 'warn' },
      { emit: 'event', level: 'error' },
    ],
  });

  prisma.$on('warn', (event) => logger.warn('Prisma warning', { message: event.message }));
  prisma.$on('error', (event) => logger.error('Prisma error', { message: event.message }));

  return prisma;
}

/**
 * Probes the database with `SELECT 1`, bounded by a timeout.
 *
 * @param {{ client?: { $queryRaw: Function } | null, timeoutMs?: number }} [options]
 *   `client` defaults to the shared PrismaClient; tests inject a fake.
 * @returns {Promise<{ status: 'up' | 'down' | 'not_configured', latencyMs?: number, error?: string }>}
 *   `error` is a short code only — connection details are never exposed.
 */
export async function checkDatabase({ client = getPrisma(), timeoutMs = HEALTH_CHECK_TIMEOUT_MS } = {}) {
  if (!client) return { status: 'not_configured' };

  const started = performance.now();
  let timer;

  try {
    await Promise.race([
      client.$queryRaw`SELECT 1`,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`Database health check timed out after ${timeoutMs}ms`);
          err.code = 'TIMEOUT';
          reject(err);
        }, timeoutMs);
      }),
    ]);
    return { status: 'up', latencyMs: Math.round(performance.now() - started) };
  } catch (err) {
    const code = err?.code ?? err?.errorCode ?? err?.name ?? 'UNKNOWN';
    logger.warn('Database health check failed', { code, message: err?.message });
    return { status: 'down', latencyMs: Math.round(performance.now() - started), error: String(code) };
  } finally {
    clearTimeout(timer);
  }
}

/** Closes the shared client's connection pool; safe to call when never connected. */
export async function disconnectDatabase() {
  if (!prisma) return;
  const client = prisma;
  prisma = null;
  await client.$disconnect();
  logger.info('Database connection closed');
}
