#!/usr/bin/env node
/**
 * Idempotent catalog import (subject, assessment types, syllabus topics).
 *
 *   npm run catalog:import -- catalog/dbms.json            # import
 *   npm run catalog:import -- catalog/dbms.json --dry-run  # report only, no writes
 *
 * Only creates missing records. Existing records are never updated or deleted;
 * differences are reported for manual review. Connects to DATABASE_URL from
 * the environment / .env — the connection string is never printed.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CatalogSchema } from '../src/modules/catalog/catalog.schema.js';
import { importCatalog } from '../src/modules/catalog/catalog.import.js';

const USAGE = 'Usage: npm run catalog:import -- <catalog.json> [--dry-run]';

function fail(message, exitCode = 1) {
  process.stderr.write(`${message}\n`);
  process.exitCode = exitCode;
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const files = args.filter((arg) => !arg.startsWith('--'));
  const unknown = args.filter((arg) => arg.startsWith('--') && arg !== '--dry-run');

  if (files.length !== 1 || unknown.length > 0) return fail(USAGE, 2);

  const file = path.resolve(files[0]);
  let catalog;
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const parsed = CatalogSchema.safeParse(raw);
    if (!parsed.success) {
      const problems = parsed.error.issues.map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`);
      return fail(`Catalog file is invalid; nothing was imported:\n${problems.join('\n')}`);
    }
    catalog = parsed.data;
  } catch (err) {
    return fail(`Could not read catalog file ${files[0]}: ${err.code === 'ENOENT' ? 'file not found' : err.message}`);
  }

  // Imported lazily so file validation works without database configuration.
  const { getPrisma, disconnectDatabase } = await import('../src/config/database.js');
  const prisma = getPrisma();
  if (!prisma) return fail('DATABASE_URL is not configured; set it in .env to import a catalog.');

  try {
    const plan = await importCatalog(prisma, catalog, { dryRun });
    const { created, unchanged, differing } = plan.counts;
    const verb = dryRun ? 'Would create' : 'Created';
    process.stdout.write(
      [
        `${dryRun ? '[dry run] ' : ''}Catalog ${catalog.subject.code} from ${path.basename(file)}`,
        `  ${verb}: ${created.subject} subject, ${created.assessmentTypes} assessment type(s), ${created.topics} topic(s)`,
        `  Already present and identical: ${unchanged}`,
        `  Already present with differences (NOT applied): ${differing}`,
        ...plan.differences.map((d) => `    - ${d.record}: ${d.field} stored=${JSON.stringify(d.stored)} file=${JSON.stringify(d.incoming)}`),
        '',
      ].join('\n'),
    );
  } catch (err) {
    const code = err?.code ?? err?.name ?? 'UNKNOWN';
    if (code === 'P2002') {
      return fail('Import aborted: a record was created concurrently (unique constraint). Nothing was imported; re-run the import.');
    }
    // Only the error code — Prisma messages can contain connection details.
    return fail(`Import failed (${code}); the transaction was rolled back and nothing was imported.`);
  } finally {
    await disconnectDatabase();
  }
}

await main();
