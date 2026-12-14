#!/usr/bin/env node
/**
 * Invitation-style student provisioning (there is no public registration).
 *
 *   npm run students:provision -- --emails-file invites.txt
 *       Creates each listed account that does not exist yet with a random
 *       temporary password (Argon2id-hashed) and mustChangePassword=true.
 *       Existing accounts are left untouched (reported as "exists").
 *
 *   npm run students:provision -- --emails-file invites.txt --reset
 *       Also issues a new temporary password for existing accounts, revokes
 *       their sessions and forces a password change (used for a lost password).
 *
 *   npm run students:provision -- --emails-file leavers.txt --deactivate
 *       Sets isActive=false and revokes all sessions. Nothing is deleted:
 *       retention/erasure policy is UNRESOLVED (see README), so no student data is removed.
 *
 *   npm run students:provision -- --emails-file list.txt --revoke-sessions
 *       Revokes all live sessions for the listed accounts only.
 *
 * The emails file holds one address per line ('#' starts a comment).
 * Temporary passwords are NEVER printed: they go to a new file in your home
 * directory, created with mode 0600, whose path is printed. Hand each password
 * over through a private channel, then delete that file.
 */
import { readFile, open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getPrisma, disconnectDatabase } from '../src/config/database.js';
import { normaliseEmail } from '../src/modules/auth/auth.service.js';
import { hashPassword, generateTemporaryPassword } from '../src/modules/auth/password.js';

const USAGE = 'Usage: npm run students:provision -- --emails-file <file> [--reset | --deactivate | --revoke-sessions] [--dry-run]';
const EMAIL_SHAPE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function parseArgs(argv) {
  const out = { file: null, mode: 'create', dryRun: false, bad: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--emails-file') out.file = argv[++i] ?? null;
    else if (a === '--reset') out.mode = out.mode === 'create' ? 'reset' : 'conflict';
    else if (a === '--deactivate') out.mode = out.mode === 'create' ? 'deactivate' : 'conflict';
    else if (a === '--revoke-sessions') out.mode = out.mode === 'create' ? 'revoke' : 'conflict';
    else if (a === '--dry-run') out.dryRun = true;
    else out.bad.push(a);
  }
  return out;
}

async function readEmails(file) {
  const text = await readFile(file, 'utf8');
  const emails = [];
  const invalid = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) continue;
    const email = normaliseEmail(line);
    if (email.length > 254 || !EMAIL_SHAPE.test(email)) invalid.push(line);
    else if (!emails.includes(email)) emails.push(email);
  }
  return { emails, invalid };
}

/** Mask an address for console output: a***@domain. */
function mask(email) {
  const [local, domain] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
}

async function revokeSessions(tx, studentId, reason, at) {
  const { count } = await tx.studentSession.updateMany({
    where: { studentId, revokedAt: null },
    data: { revokedAt: at, revokeReason: reason },
  });
  if (count > 0) {
    await tx.studentActivity.create({
      data: { studentId, type: 'SESSION_REVOKED', metadata: { reason, count, source: 'provisioning-cli' } },
    });
  }
  return count;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.file || args.bad.length || args.mode === 'conflict') {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  const { emails, invalid } = await readEmails(args.file);
  if (invalid.length) {
    process.stderr.write(`Refusing: ${invalid.length} line(s) are not valid email addresses.\n`);
    process.exitCode = 2;
    return;
  }
  if (!emails.length) {
    process.stderr.write('No email addresses found.\n');
    process.exitCode = 2;
    return;
  }

  const prisma = getPrisma();
  if (!prisma) {
    process.stderr.write('DATABASE_URL is not configured.\n');
    process.exitCode = 1;
    return;
  }

  const issued = []; // { email, password } — only ever written to the 0600 file
  const report = [];
  try {
    for (const email of emails) {
      const existing = await prisma.student.findUnique({ where: { institutionalEmail: email } });
      const at = new Date();

      if (args.mode === 'create' || args.mode === 'reset') {
        if (existing && args.mode === 'create') { report.push([email, 'exists (unchanged)']); continue; }
        if (args.dryRun) { report.push([email, existing ? 'would reset' : 'would create']); continue; }
        const password = generateTemporaryPassword();
        const passwordHash = await hashPassword(password);
        if (existing) {
          await prisma.$transaction(async (tx) => {
            await tx.studentCredential.upsert({
              where: { studentId: existing.id },
              update: { passwordHash, passwordChangedAt: at, failedLoginCount: 0, lockedUntil: null },
              create: { studentId: existing.id, passwordHash, passwordChangedAt: at },
            });
            await tx.student.update({ where: { id: existing.id }, data: { mustChangePassword: true, isActive: true } });
            await revokeSessions(tx, existing.id, 'ADMIN_REVOKED', at);
          });
          report.push([email, 'reset: temporary password issued']);
        } else {
          await prisma.student.create({
            data: {
              institutionalEmail: email,
              isActive: true,
              mustChangePassword: true,
              credential: { create: { passwordHash, passwordChangedAt: at } },
            },
          });
          report.push([email, 'created: temporary password issued']);
        }
        issued.push({ email, password });
        continue;
      }

      if (!existing) { report.push([email, 'not found (skipped)']); continue; }
      if (args.dryRun) { report.push([email, `would ${args.mode === 'deactivate' ? 'deactivate' : 'revoke sessions'}`]); continue; }
      if (args.mode === 'deactivate') {
        const count = await prisma.$transaction(async (tx) => {
          await tx.student.update({ where: { id: existing.id }, data: { isActive: false } });
          return revokeSessions(tx, existing.id, 'ACCOUNT_DEACTIVATED', at);
        });
        report.push([email, `deactivated (${count} session(s) revoked; no data deleted)`]);
      } else {
        const count = await prisma.$transaction((tx) => revokeSessions(tx, existing.id, 'ADMIN_REVOKED', at));
        report.push([email, `${count} session(s) revoked`]);
      }
    }

    if (issued.length) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const outPath = path.join(os.homedir(), `aib-provisioning-${stamp}.txt`);
      const handle = await open(outPath, 'wx', 0o600);
      try {
        await handle.writeFile(
          '# Temporary passwords. Hand over privately, then delete this file.\n'
          + '# Each student must choose a new password at first login.\n'
          + issued.map((r) => `${r.email}\t${r.password}`).join('\n') + '\n',
        );
      } finally {
        await handle.close();
      }
      process.stdout.write(`Temporary passwords written to ${outPath} (mode 0600). They are not shown here.\n`);
    }
    for (const [email, outcome] of report) process.stdout.write(`${mask(email)}  ${outcome}\n`);
  } finally {
    await disconnectDatabase();
  }
}

main().catch((err) => {
  process.stderr.write(`Provisioning failed: ${err.code ?? err.name ?? 'error'}\n`);
  process.exitCode = 1;
});
