import { ZodError } from 'zod';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';

/**
 * Maps any thrown error to { statusCode, code, message, details }.
 * Unknown errors become a generic 500 so internals never leak to clients.
 */
function normalize(err) {
  if (err instanceof AppError) {
    return { statusCode: err.statusCode, code: err.code, message: err.message, details: err.details, headers: err.headers };
  }

  if (err instanceof ZodError) {
    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      details: err.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    };
  }

  // Errors raised by express.json() (body-parser).
  if (err?.type === 'entity.parse.failed') {
    return { statusCode: 400, code: 'INVALID_JSON', message: 'Request body is not valid JSON' };
  }
  if (err?.type === 'entity.too.large') {
    return { statusCode: 413, code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds the size limit' };
  }

  // Other client errors from Express/middleware that are explicitly safe to expose.
  const status = err?.status ?? err?.statusCode;
  if (Number.isInteger(status) && status >= 400 && status < 500 && err.expose) {
    return { statusCode: status, code: 'BAD_REQUEST', message: err.message };
  }

  return { statusCode: 500, code: 'INTERNAL_ERROR', message: 'Internal server error' };
}

// Express recognises error handlers by their four-argument signature.
// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    return next(err);
  }

  const { statusCode, code, message, details, headers } = normalize(err);
  if (headers) for (const [name, value] of Object.entries(headers)) res.set(name, value);
  const logMeta = { requestId: req.id, code, method: req.method, path: req.originalUrl };

  if (statusCode >= 500) {
    logger.error('Unhandled error', { ...logMeta, err });
  } else {
    logger.debug('Client error', { ...logMeta, message });
  }

  res.status(statusCode).json({
    error: {
      code,
      message,
      ...(details !== undefined && { details }),
      requestId: req.id,
    },
  });
}
