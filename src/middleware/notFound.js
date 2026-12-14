import { AppError } from '../utils/AppError.js';

/** Catch-all for unmatched routes; must be registered after all routers. */
export function notFound(req, _res, next) {
  next(new AppError(404, 'NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`));
}
