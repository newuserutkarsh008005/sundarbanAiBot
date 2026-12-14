import { createHash, timingSafeEqual } from 'node:crypto';
import { AppError } from '../utils/AppError.js';

const digest = (value) => createHash('sha256').update(value, 'utf8').digest();

/**
 * Protects ingestion endpoints with a shared secret in the `x-ingestion-key`
 * header. Fails closed: with no key configured every request is refused.
 * Compares SHA-256 digests in constant time; the key is never logged or echoed.
 *
 * @param {string|undefined} expectedKey config.ingestionApiKey
 */
export function requireIngestionKey(expectedKey) {
  const expected = expectedKey ? digest(expectedKey) : null;

  return (req, _res, next) => {
    if (!expected) {
      return next(new AppError(503, 'INGESTION_NOT_CONFIGURED', 'Ingestion is disabled until INGESTION_API_KEY is configured'));
    }
    const provided = req.get('x-ingestion-key');
    if (!provided || !timingSafeEqual(digest(provided), expected)) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Missing or invalid x-ingestion-key header'));
    }
    return next();
  };
}
