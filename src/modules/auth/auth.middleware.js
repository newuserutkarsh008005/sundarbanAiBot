import { AppError } from '../../utils/AppError.js';
import { readSessionToken } from './cookies.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Private, per-student responses must never be cached by a browser or proxy. */
export function noStore(req, res, next) {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
  next();
}

/** Resolves the session cookie (if any) to req.auth. Never trusts an id or email from the request. */
export function attachAuth(authService) {
  return async function attachAuthMiddleware(req, res, next) {
    try {
      const token = readSessionToken(req);
      req.sessionToken = token;
      req.auth = token ? await authService.authenticate(token) : null;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireStudent(req, res, next) {
  if (!req.auth) return next(new AppError(401, 'AUTH_REQUIRED', 'Sign in to continue.'));
  next();
}

/** A provisioned temporary password must be replaced before any learning data is shown. */
export function requirePasswordCurrent(req, res, next) {
  if (req.auth?.student?.mustChangePassword) {
    return next(new AppError(403, 'PASSWORD_CHANGE_REQUIRED', 'Change your temporary password to continue.'));
  }
  next();
}

/**
 * Cross-site request protection for state-changing requests:
 * 1. An Origin header, when present, must be one of the configured origins; a browser
 *    reporting Sec-Fetch-Site: cross-site is refused.
 * 2. With a session, X-CSRF-Token must equal HMAC(secret, session token).
 * The cookie is also SameSite=Strict.
 */
export function requireSameOrigin(allowedOrigins) {
  const allowed = new Set(allowedOrigins);
  return function sameOrigin(req, res, next) {
    if (SAFE_METHODS.has(req.method)) return next();
    const origin = req.get('origin');
    if (origin !== undefined && !allowed.has(origin)) {
      return next(new AppError(403, 'CSRF_REJECTED', 'Request origin is not allowed.'));
    }
    if (origin === undefined && req.get('sec-fetch-site') === 'cross-site') {
      return next(new AppError(403, 'CSRF_REJECTED', 'Cross-site request refused.'));
    }
    next();
  };
}

export function requireCsrf(authService) {
  return function csrf(req, res, next) {
    if (SAFE_METHODS.has(req.method)) return next();
    if (!authService.verifyCsrf(req.auth, req.sessionToken, req.get('x-csrf-token'))) {
      return next(new AppError(403, 'CSRF_REJECTED', 'Missing or invalid CSRF token. Reload the page and try again.'));
    }
    next();
  };
}
