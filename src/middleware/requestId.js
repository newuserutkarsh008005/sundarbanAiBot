import { randomUUID } from 'node:crypto';

const SAFE_ID = /^[\w.-]{1,128}$/;

/**
 * Gives every request an id (reusing a well-formed incoming X-Request-Id),
 * exposes it as req.id and echoes it back so logs and responses can be correlated.
 */
export function requestId(req, res, next) {
  const incoming = req.get('x-request-id');
  req.id = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.set('X-Request-Id', req.id);
  next();
}
