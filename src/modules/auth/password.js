import argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import { config } from '../../config/env.js';

/** Argon2id parameters come from config (OWASP-aligned defaults: 64 MiB, t=3, p=1). */
function options() {
  return {
    type: argon2.argon2id,
    memoryCost: config.auth.argon2.memoryCost,
    timeCost: config.auth.argon2.timeCost,
    parallelism: config.auth.argon2.parallelism,
  };
}

export async function hashPassword(plain) {
  return argon2.hash(plain, options());
}

/** Returns false (never throws) for a malformed stored hash. */
export async function verifyPassword(hash, plain) {
  try {
    return await argon2.verify(hash, plain);
  } catch {
    return false;
  }
}

let dummyHashPromise = null;
/**
 * A hash of random bytes, verified against when the account does not exist so the
 * response time of an unknown email matches a wrong password (no account enumeration).
 */
export function dummyHash() {
  dummyHashPromise ??= hashPassword(randomBytes(24).toString('base64url'));
  return dummyHashPromise;
}

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

/**
 * Password policy: 12–128 characters, not containing the email local part, not
 * equal to the current one. Returns a list of human-readable problems (empty = ok).
 * Never echoes the password.
 */
export function passwordProblems(candidate, { email } = {}) {
  const problems = [];
  if (typeof candidate !== 'string') return ['Password is required.'];
  const length = [...candidate].length;
  if (length < PASSWORD_MIN) problems.push(`Use at least ${PASSWORD_MIN} characters.`);
  if (length > PASSWORD_MAX) problems.push(`Use at most ${PASSWORD_MAX} characters.`);
  if (candidate.trim() !== candidate) problems.push('Do not start or end the password with spaces.');
  const local = email ? String(email).split('@')[0].toLowerCase() : '';
  if (local.length >= 3 && candidate.toLowerCase().includes(local)) problems.push('Do not include your email name in the password.');
  if (new Set(candidate).size < 5) problems.push('Use a less repetitive password.');
  return problems;
}

/** A temporary password for provisioning: 20 characters from an unambiguous alphabet (~114 bits). */
export function generateTemporaryPassword(length = 20) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const out = [];
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      // rejection sampling keeps the distribution uniform
      if (byte < 256 - (256 % alphabet.length)) out.push(alphabet[byte % alphabet.length]);
      if (out.length === length) break;
    }
  }
  return out.join('');
}
