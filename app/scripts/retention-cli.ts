#!/usr/bin/env tsx
/**
 * L2.5 — retention CLI: one pass over every tenant, driven by each tenant's
 * country rule pack.
 *
 *   DATABASE_PATH=/tmp/pdpl.db npx tsx scripts/retention-cli.ts              # dry run (default)
 *   DATABASE_PATH=/tmp/pdpl.db npx tsx scripts/retention-cli.ts --apply       # act
 *
 * A dry run reads the tenants, resolves each pack through the same resolver
 * the send gate uses, and prints what would be deleted. It performs no write:
 * no person row, no audit row, no schema change. Only --apply deletes, and
 * only after every tenant resolved a pack — a tenant with no jurisdiction or
 * no shipped pack refuses the whole run and names itself.
 *
 * The clock is the system clock. Tests inject a Test Clock and a throwaway
 * database; this CLI never defaults the database path (the live runtime DB is
 * named explicitly).
 */

import Database from 'better-sqlite3';

import { systemClock } from '../src/db/retention';
import {
  RetentionRefusalError,
  RetentionSchemaError,
  runRetentionFromPacks,
} from '../src/db/retentionRunner';

const USAGE = `usage: retention-cli [--dry-run | --apply]

  (no flag)   dry run: report what would be deleted, write nothing  [default]
  --dry-run   explicit dry run; same behaviour as omitting the flag
  --apply     delete rows past each tenant's pack window and write one audit
              row per tenant (all in one transaction)

Environment:
  DATABASE_PATH   SQLite database to inspect. Required; the runner never guesses.

Exit codes:
  0  run completed (dry run or apply)
  1  refused: a tenant has no jurisdiction or no rule pack, or the schema is
     not migrated; nothing was written
  2  usage error (unknown/mutually exclusive flags, missing DATABASE_PATH)
`;

function parseArgs(argv: string[]): { apply: boolean; dryRun: boolean } {
  const known = new Set(['--dry-run', '--apply']);
  const unknown = argv.filter((arg) => !known.has(arg) && arg !== '-h' && arg !== '--help');
  if (unknown.length > 0) {
    throw new Error(`unknown argument(s): ${unknown.join(', ')}`);
  }
  const apply = argv.includes('--apply');
  const dryRun = argv.includes('--dry-run');
  if (apply && dryRun) {
    throw new Error('--apply and --dry-run are mutually exclusive');
  }
  // Dry run is the default: only an explicit --apply acts.
  return { apply, dryRun: dryRun || !apply };
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return;
  }

  let options: { apply: boolean; dryRun: boolean };
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`retention: ${(error as Error).message}`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }

  const dbPath = process.env.DATABASE_PATH;
  if (!dbPath) {
    console.error('retention: DATABASE_PATH is required (e.g. /tmp/pdpl-check.db). Refusing to guess.');
    process.exitCode = 2;
    return;
  }

  const db = new Database(dbPath);
  try {
    const results = runRetentionFromPacks(db, systemClock, { apply: options.apply });
    if (results.length === 0) {
      console.log('no tenants found; nothing to retain');
    }
    for (const result of results) {
      const verb = options.apply ? 'deleted' : 'would delete';
      const audit = result.auditId === null ? '' : ` audit=${result.auditId}`;
      console.log(
        `tenant ${result.tenantId} ${result.tenantSlug}: jurisdiction=${result.jurisdiction} ` +
          `pack=${result.packVersion} window=${result.retentionDays}d ` +
          `considered=${result.rowsConsidered} ${verb}=${result.rowsActedOn}${audit}`,
      );
    }
    const total = results.reduce((sum, result) => sum + result.rowsActedOn, 0);
    console.log(
      `${options.apply ? 'retention apply complete' : 'retention dry run (no writes)'}: ` +
        `${results.length} tenant(s), ${total} row(s) ${options.apply ? 'deleted' : 'would be deleted'}`,
    );
  } catch (error) {
    if (error instanceof RetentionRefusalError) {
      console.error(error.message);
      for (const refusal of error.refusals) {
        const jurisdiction = refusal.jurisdiction === null ? '<unset>' : refusal.jurisdiction;
        console.error(
          `  tenant ${refusal.tenantSlug} (id ${refusal.tenantId}): jurisdiction ${jurisdiction} — ${refusal.reason}`,
        );
      }
      console.error('no rows were deleted and no audit row was written');
      process.exitCode = 1;
    } else if (error instanceof RetentionSchemaError) {
      console.error(error.message);
      process.exitCode = 1;
    } else {
      console.error(`retention failed: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}

main();