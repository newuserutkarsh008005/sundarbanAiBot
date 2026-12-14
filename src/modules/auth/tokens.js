import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** 32 random bytes, base64url: an opaque bearer secret. Only its sha256 is stored. */
export function newToken() {
  return randomBytes(32).toString('base64url');
}

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

/** Keyed hash for rate-limit keys (email, IP) so the table holds no raw email or IP. */
export function hmacHex(secret, value) {
  return createHmac('sha256', secret).update(value).digest('hex');
}

export function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export function looksLikeToken(value) {
  return typeof value === 'string' && TOKEN_RE.test(value);
}
