import { AppError } from '../../utils/AppError.js';
import { uuidv7 } from '../../utils/uuidv7.js';
import { storeUnavailable, withStore } from '../common/db-availability.js';
import { dummyHash, hashPassword, passwordProblems, verifyPassword } from './password.js';
import { hmacHex, looksLikeToken, newToken, safeEqualHex, sha256Hex } from './tokens.js';

/**
 * Student authentication backed by PostgreSQL (Prisma).
 *
 * - Passwords: Argon2id only (DB CHECK enforces the `$argon2id$` prefix).
 * - Sessions: opaque 256-bit token in an HttpOnly cookie; only sha256(token) is stored.
 * - CSRF: token = HMAC(secret, 'csrf:' + sessionToken); only its sha256 is stored.
 * - Rate limits: failed logins per (email, IP) and per IP, counted from login_attempts,
 *   whose keys are HMACs (no raw email or IP stored).
 * - Lockout: 10 consecutive failures lock the account for 15 minutes. The response is the
 *   same generic 401 as a wrong password, so a lock does not reveal that an account exists.
 * - No public registration: accounts exist only through the provisioning CLI.
 */

export const LOGIN_LIMITS = Object.freeze({
  windowMinutes: 15,
  perEmailAndIp: 5,
  perIp: 30,
  lockAfterFailures: 10,
  lockMinutes: 15,
});

const SLIDE_AFTER_MS = 60_000;
const STORE = 'AUTH_STORE_UNAVAILABLE';
const INVALID = () =>
  new AppError(
    401,
    'INVALID_CREDENTIALS',
    'Email or password is incorrect, or the account is temporarily locked after repeated failures.',
  );

export function normaliseEmail(email) {
  return String(email ?? '').trim().toLowerCase();
}

export function createAuthService({ prisma, auth, now = () => new Date() }) {
  const secret = auth?.hmacSecret;

  function requireReady() {
    if (!prisma) throw storeUnavailable(STORE, 'Student accounts are unavailable: the database is not configured.');
    if (!secret) throw storeUnavailable(STORE, 'Student accounts are unavailable: AUTH_HMAC_SECRET is not configured.');
  }

  const csrfFor = (token) => hmacHex(secret, `csrf:${token}`);
  const emailKeyFor = (email) => hmacHex(secret, `email:${email}`);
  const ipKeyFor = (ip) => hmacHex(secret, `ip:${ip ?? 'unknown'}`);

  function newSessionData(studentId, userAgent, at) {
    const token = newToken();
    const absoluteExpiresAt = new Date(at.getTime() + auth.absoluteHours * 3_600_000);
    const idleExpiresAt = new Date(Math.min(at.getTime() + auth.idleMinutes * 60_000, absoluteExpiresAt.getTime()));
    return {
      token,
      csrfToken: csrfFor(token),
      data: {
        id: uuidv7(at.getTime()),
        studentId,
        tokenHash: sha256Hex(token),
        csrfTokenHash: sha256Hex(csrfFor(token)),
        createdAt: at,
        lastSeenAt: at,
        idleExpiresAt,
        absoluteExpiresAt,
        userAgentHash: userAgent ? sha256Hex(String(userAgent).slice(0, 512)) : null,
      },
    };
  }

  const activity = (tx, studentId, type, requestId, metadata = {}, at = now()) =>
    tx.studentActivity.create({
      data: { id: uuidv7(at.getTime()), studentId, type, requestId: requestId ?? null, metadata, occurredAt: at },
    });

  async function checkRateLimit(emailKey, ipKey, at) {
    const since = new Date(at.getTime() - LOGIN_LIMITS.windowMinutes * 60_000);
    const [pair, ip] = await Promise.all([
      prisma.loginAttempt.count({ where: { emailKey, ipKey, succeeded: false, createdAt: { gte: since } } }),
      prisma.loginAttempt.count({ where: { ipKey, succeeded: false, createdAt: { gte: since } } }),
    ]);
    if (pair >= LOGIN_LIMITS.perEmailAndIp || ip >= LOGIN_LIMITS.perIp) {
      throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many failed sign-in attempts. Wait 15 minutes and try again.', undefined, {
        headers: { 'Retry-After': String(LOGIN_LIMITS.windowMinutes * 60) },
      });
    }
  }

  /** Returns { token, csrfToken, student, session } or throws 401/429/503. */
  async function login({ email, password, ip, userAgent, requestId, replaceToken }) {
    requireReady();
    const at = now();
    const normalised = normaliseEmail(email);
    const emailKey = emailKeyFor(normalised);
    const ipKey = ipKeyFor(ip);

    return withStore(STORE, async () => {
      await checkRateLimit(emailKey, ipKey, at);
      const fallbackHash = await dummyHash();

      const result = await prisma.$transaction(
        async (tx) => {
          // Serialise concurrent logins for the same email so the failure counter cannot be raced.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${emailKey}, 0))`;
          const student = await tx.student.findUnique({
            where: { institutionalEmail: normalised },
            include: { credential: true },
          });
          const recordAttempt = (succeeded) =>
            tx.loginAttempt.create({ data: { id: uuidv7(at.getTime()), emailKey, ipKey, succeeded, createdAt: at } });

          if (!student || !student.isActive || !student.credential) {
            await verifyPassword(fallbackHash, String(password ?? ''));
            await recordAttempt(false);
            return { ok: false };
          }
          const cred = student.credential;
          if (cred.lockedUntil && cred.lockedUntil > at) {
            await verifyPassword(fallbackHash, String(password ?? ''));
            await recordAttempt(false);
            await activity(tx, student.id, 'LOGIN_FAILED', requestId, { reason: 'locked' }, at);
            return { ok: false };
          }
          const valid = await verifyPassword(cred.passwordHash, String(password ?? ''));
          if (!valid) {
            const failures = cred.failedLoginCount + 1;
            const lock = failures >= LOGIN_LIMITS.lockAfterFailures;
            await tx.studentCredential.update({
              where: { studentId: student.id },
              data: lock
                ? { failedLoginCount: 0, lockedUntil: new Date(at.getTime() + LOGIN_LIMITS.lockMinutes * 60_000) }
                : { failedLoginCount: failures },
            });
            await recordAttempt(false);
            await activity(tx, student.id, 'LOGIN_FAILED', requestId, { reason: 'password' }, at);
            if (lock) await activity(tx, student.id, 'ACCOUNT_LOCKED', requestId, { minutes: LOGIN_LIMITS.lockMinutes }, at);
            return { ok: false };
          }

          await tx.studentCredential.update({
            where: { studentId: student.id },
            data: { failedLoginCount: 0, lockedUntil: null },
          });
          const updated = await tx.student.update({ where: { id: student.id }, data: { lastLoginAt: at } });
          if (replaceToken && looksLikeToken(replaceToken)) {
            await tx.studentSession.updateMany({
              where: { tokenHash: sha256Hex(replaceToken), studentId: student.id, revokedAt: null },
              data: { revokedAt: at, revokeReason: 'ROTATED' },
            });
          }
          const fresh = newSessionData(student.id, userAgent, at);
          const session = await tx.studentSession.create({ data: fresh.data });
          await recordAttempt(true);
          await activity(tx, student.id, 'LOGIN_SUCCEEDED', requestId, {}, at);
          return { ok: true, token: fresh.token, csrfToken: fresh.csrfToken, student: updated, session };
        },
        { maxWait: 5_000, timeout: 20_000 },
      );
      if (!result.ok) throw INVALID();
      return result;
    });
  }

  /** Resolves a session token to { session, student, csrfToken } or null. Slides the idle expiry. */
  async function authenticate(token) {
    if (!looksLikeToken(token)) return null;
    requireReady();
    return withStore(STORE, async () => {
      const at = now();
      const session = await prisma.studentSession.findUnique({
        where: { tokenHash: sha256Hex(token) },
        include: { student: true },
      });
      if (!session || session.revokedAt || session.idleExpiresAt <= at || session.absoluteExpiresAt <= at) return null;
      if (!session.student?.isActive) return null;
      let current = session;
      if (at.getTime() - session.lastSeenAt.getTime() > SLIDE_AFTER_MS) {
        const idleExpiresAt = new Date(
          Math.min(at.getTime() + auth.idleMinutes * 60_000, session.absoluteExpiresAt.getTime()),
        );
        const { count } = await prisma.studentSession.updateMany({
          where: { id: session.id, revokedAt: null },
          data: { lastSeenAt: at, idleExpiresAt },
        });
        if (count === 0) return null;
        current = { ...session, lastSeenAt: at, idleExpiresAt };
      }
      const { student, ...rest } = current;
      return { session: rest, student, csrfToken: csrfFor(token) };
    });
  }

  function verifyCsrf(authContext, token, presented) {
    if (!authContext || typeof presented !== 'string' || presented.length !== 64) return false;
    const expected = csrfFor(token);
    return safeEqualHex(presented, expected) && safeEqualHex(sha256Hex(presented), authContext.session.csrfTokenHash);
  }

  async function logout(authContext, requestId) {
    requireReady();
    return withStore(STORE, async () => {
      const at = now();
      await prisma.$transaction([
        prisma.studentSession.updateMany({
          where: { id: authContext.session.id, revokedAt: null },
          data: { revokedAt: at, revokeReason: 'LOGOUT' },
        }),
        activity(prisma, authContext.student.id, 'LOGOUT', requestId, {}, at),
      ]);
    });
  }

  /** Verifies the current password, stores a new Argon2id hash, revokes every session and issues a new one. */
  async function changePassword(authContext, { currentPassword, newPassword, userAgent, requestId }) {
    requireReady();
    const student = authContext.student;
    const problems = passwordProblems(newPassword, { email: student.institutionalEmail });
    if (currentPassword === newPassword) problems.push('Choose a password different from the current one.');
    if (problems.length) throw new AppError(400, 'WEAK_PASSWORD', 'The new password does not meet the policy.', problems);

    return withStore(STORE, async () => {
      const cred = await prisma.studentCredential.findUnique({ where: { studentId: student.id } });
      const ok = cred ? await verifyPassword(cred.passwordHash, String(currentPassword ?? '')) : false;
      if (!ok) throw new AppError(400, 'CURRENT_PASSWORD_INCORRECT', 'The current password is incorrect.');
      const passwordHash = await hashPassword(newPassword);
      const at = now();
      const fresh = newSessionData(student.id, userAgent, at);
      const [, updated, , session] = await prisma.$transaction([
        prisma.studentCredential.update({
          where: { studentId: student.id },
          data: { passwordHash, passwordChangedAt: at, failedLoginCount: 0, lockedUntil: null },
        }),
        prisma.student.update({ where: { id: student.id }, data: { mustChangePassword: false } }),
        prisma.studentSession.updateMany({
          where: { studentId: student.id, revokedAt: null },
          data: { revokedAt: at, revokeReason: 'PASSWORD_CHANGED' },
        }),
        prisma.studentSession.create({ data: fresh.data }),
        activity(prisma, student.id, 'PASSWORD_CHANGED', requestId, {}, at),
      ]);
      return { token: fresh.token, csrfToken: fresh.csrfToken, student: updated, session };
    });
  }

  return { login, authenticate, verifyCsrf, logout, changePassword };
}

/** What a student may see about their own account. */
export function publicStudent(student) {
  return {
    email: student.institutionalEmail,
    mustChangePassword: student.mustChangePassword,
    lastLoginAt: student.lastLoginAt,
  };
}

export function publicSession(session) {
  return { idleExpiresAt: session.idleExpiresAt, absoluteExpiresAt: session.absoluteExpiresAt };
}
