/**
 * Shared helpers for the student integration tests (Neon).
 *
 * Safety:
 *  - The target branch must be named explicitly on the command line:
 *      STUDENT_ITEST_BRANCH=<branch> STUDENT_ITEST_DATABASE=<db> npm run test:integration
 *    and is verified through the read-only Neon API guard before any client is created.
 *  - Accounts are disposable: `itest-<run>-<n>@example.edu` (reserved domain), with a
 *    random password generated in memory and never printed or written anywhere.
 *  - Cleanup DEACTIVATES the accounts and revokes their sessions. Nothing is deleted:
 *    student-data erasure is unresolved policy, so no test deletes student rows.
 *  - Output never contains connection strings, hosts, passwords, tokens or hashes.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** Loads .env and verifies the Neon target. Exits the process (refusal) on any doubt. */
export async function prepareStudentTarget() {
  process.env.NODE_ENV = 'test';
  process.env.LOG_LEVEL = 'silent';
  const envFile = path.join(root, '.env');
  if (!existsSync(envFile)) refuse('.env not found');
  const fromCli = {
    branch: process.env.STUDENT_ITEST_BRANCH,
    database: process.env.STUDENT_ITEST_DATABASE,
  };
  process.loadEnvFile(envFile);
  if (!fromCli.branch || !fromCli.database) {
    refuse('set STUDENT_ITEST_BRANCH and STUDENT_ITEST_DATABASE on the command line to name the Neon target explicitly');
  }
  const { verifyNeonDevBranch, redact } = await import('../../../scripts/lib/neon-guard.js');
  try {
    const result = await verifyNeonDevBranch({
      expectedBranch: fromCli.branch,
      expectedDatabase: fromCli.database,
      authorizeProtectedBranch: fromCli.branch,
    });
    console.log(`# student itest target: Neon branch "${result.branchName}", database "${result.database}"`);
    return result;
  } catch (err) {
    refuse(redact(err.message));
  }
}

function refuse(message) {
  console.error(`REFUSED: ${message}`);
  process.exit(1);
}

export const runId = `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;

/** Creates a disposable active student. Returns { id, email, password } (password stays in memory). */
export async function createDisposableStudent(prisma, n, { mustChangePassword = false } = {}) {
  const { hashPassword, generateTemporaryPassword } = await import('../../../src/modules/auth/password.js');
  const email = `itest-${runId}-${n}@example.edu`;
  const password = generateTemporaryPassword(24);
  const at = new Date();
  const student = await prisma.student.create({
    data: {
      institutionalEmail: email,
      isActive: true,
      mustChangePassword,
      credential: { create: { passwordHash: await hashPassword(password), passwordChangedAt: at } },
    },
  });
  return { id: student.id, email, password };
}

/** Deactivates disposable students and revokes their sessions. Never deletes. */
export async function deactivateStudents(prisma, ids) {
  if (!ids.length) return;
  const at = new Date();
  await prisma.studentSession.updateMany({
    where: { studentId: { in: ids }, revokedAt: null },
    data: { revokedAt: at, revokeReason: 'ADMIN_REVOKED' },
  });
  await prisma.student.updateMany({ where: { id: { in: ids } }, data: { isActive: false } });
}

/** Minimal HTTP client with a cookie jar, CSRF header and a fixed allowed Origin. */
export class Client {
  constructor(base, origin) {
    this.base = base;
    this.origin = origin;
    this.cookies = new Map();
    this.csrf = null;
  }

  async req(method, url, body, headers = {}) {
    const h = { Accept: 'application/json', ...headers };
    if (this.cookies.size) h.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (method !== 'GET') {
      h.Origin = this.origin;
      if (this.csrf && !('X-CSRF-Token' in h)) h['X-CSRF-Token'] = this.csrf;
    }
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(this.base + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (/Max-Age=0/i.test(line) || value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 200) }; }
    return { status: res.status, body: json, headers: res.headers };
  }

  async login(email, password) {
    const r = await this.req('POST', '/api/v1/auth/login', { email, password });
    if (r.status === 200) this.csrf = r.body.csrfToken;
    return r;
  }
}
