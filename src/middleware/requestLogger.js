import { logger } from '../utils/logger.js';

/** Logs one line per completed request with status and duration. */
export function requestLogger(req, res, next) {
  const start = process.hrtime.bigint();

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    const meta = {
      requestId: req.id,
      status: res.statusCode,
      durationMs: Math.round(durationMs * 10) / 10,
    };
    const line = `${req.method} ${req.originalUrl}`;

    if (res.statusCode >= 500) logger.error(line, meta);
    else if (res.statusCode >= 400) logger.warn(line, meta);
    else logger.info(line, meta);
  });

  next();
}
