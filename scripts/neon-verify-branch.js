#!/usr/bin/env node
/**
 * npm run neon:verify — read-only check that .env targets the Neon dev branch.
 * Prints only the branch name, default flag and database name.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyNeonDevBranch, GuardError, redact } from './lib/neon-guard.js';

const envFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.env');
if (!existsSync(envFile)) {
  process.stderr.write('REFUSED: .env not found in the project root\n');
  process.exit(1);
}
process.loadEnvFile(envFile);

try {
  const { branchName, isDefault, database, explicitlyAuthorized } = await verifyNeonDevBranch();
  const note = explicitlyAuthorized ? ' — protected branch, EXPLICITLY AUTHORIZED for this run' : '';
  process.stdout.write(`VERIFIED: Neon branch "${branchName}" (default: ${isDefault}), database "${database}"${note}\n`);
} catch (err) {
  const detail = err.result ? ` [branch "${err.result.branchName}", default: ${err.result.isDefault}, database "${err.result.database}"]` : '';
  process.stderr.write(`REFUSED: ${redact(err instanceof GuardError ? err.message : `unexpected error (${err?.name})`)}${detail}\n`);
  process.exit(1);
}
