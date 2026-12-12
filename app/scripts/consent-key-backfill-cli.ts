#!/usr/bin/env tsx
/**
 * L1.11b — consent_key backfill CLI.
 *
 * Rows recorded before L1.11 carry an empty `consent_key` and are refused by
 * the gate with `consent_key_outdated`. This tool measures that hole and, only
 * on an explicit apply, backfills a chosen wording version onto the empty
 * rows. It does not decide between backfill and forced re-collection; the
 * report exists so the owner can size that decision.
 *
 *   DATABASE_PATH=/tmp/basis.db npx tsx scripts/consent-key-backfill-cli.ts            # report only, writes nothing
 *   DATABASE_PATH=/tmp/basis.db npx tsx scripts/consent-key-backfill-cli.ts --json     # report as JSON
 *   DATABASE_PATH=/tmp/basis.db npx tsx scripts/consent-key-backfill-cli.ts --apply --wording-key pdpl.consent
 *   DATABASE_PATH=/tmp/basis.db npx tsx scripts/consent-key-backfill-cli.ts --apply --wording-key ae.consent --tenant 202
 *   DATABASE_PATH=/tmp/basis.db npx tsx scripts/consent-key-backfill-cli.ts --apply --wording-key pdpl.consent --max-rows 50 --i-mean-it
 *
 * DATABASE_PATH is required and never defaulted. Report opens the database
 * read-only. --apply with no --wording-key, with a key outside the wording
 * registry, or beyond --max-rows (default 500) without --i-mean-it is refused
 * before anything is written. Exit codes: 0 ok, 2 refused/usage, 1 error.
 */

import Database from 'better-sqlite3';

import {
  BackfillRefusedError,
  DEFAULT_MAX_ROWS,
  applyConsentKeyBackfill,
  consentWordingKeys,
  packForConsentWordingKey,
  reportEmptyConsentKeys,
  type BackfillFilters,
} from '../src/services/consentKeyBackfill.js';

interface CliOptions extends BackfillFilters {
  apply: boolean;
  iMeanIt: boolean;
  json: boolean;
  maxRows?: number;
  help: boolean;
}

const USAGE = `usage:
  DATABASE_PATH=<db> npx tsx scripts/consent-key-backfill-cli.ts [report options]
  DATABASE_PATH=<db> npx tsx scripts/consent-key-backfill-cli.ts --apply --wording-key <key> [options]

report options (default; writes nothing, opens the DB read-only):
  --tenant <user_id>       only this tenant (leads.user_id; 'unassigned' for rows with no lead)
  --jurisdiction <SA|AE>   only this jurisdiction pack
  --wording-key <key>      only the pack this consent wording key belongs to (known: ${consentWordingKeys().join(', ')})
  --json                   machine-readable report

apply options (writes; requires an explicit known --wording-key):
  --apply                  stamp the wording key onto empty rows in scope, in one transaction
  --wording-key <key>      consent wording version to stamp (required with --apply)
  --max-rows <n>           refuse if the in-scope count exceeds n (default ${DEFAULT_MAX_ROWS})
  --i-mean-it              override the --max-rows bound
  --tenant <user_id>       narrow the apply to one tenant
  --jurisdiction <SA|AE>   narrow the apply to one pack (must match the key's pack)

exit codes: 0 ok | 2 refused or usage error | 1 unexpected error`;

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { apply: false, iMeanIt: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const eq = argv[i].indexOf('=');
    const flag = eq === -1 ? argv[i] : argv[i].slice(0, eq);
    const inline = eq === -1 ? undefined : argv[i].slice(eq + 1);
    const takeValue = (): string => {
      if (inline !== undefined && inline !== '') return inline;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new BackfillRefusedError('missing_wording_key', `${flag} requires a value`);
      }
      i += 1;
      return next;
    };
    switch (flag) {
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--apply':
        options.apply = true;
        break;
      case '--i-mean-it':
        options.iMeanIt = true;
        break;
      case '--json':
        options.json = true;
        break;
      case '--wording-key':
        options.wordingKey = takeValue();
        break;
      case '--tenant':
        options.tenant = takeValue();
        break;
      case '--jurisdiction':
        options.jurisdiction = takeValue().toUpperCase();
        break;
      case '--max-rows': {
        const raw = takeValue();
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 0) {
          throw new BackfillRefusedError('invalid_max_rows', `--max-rows must be a non-negative integer, got ${JSON.stringify(raw)}`);
        }
        options.maxRows = parsed;
        break;
      }
      default:
        throw new BackfillRefusedError('missing_wording_key', `unknown option ${JSON.stringify(flag)}\n${USAGE}`);
    }
  }
  return options;
}

function main(): void {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`refused: ${(error as Error).message}`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(USAGE);
    return;
  }

  const dbPath = process.env.DATABASE_PATH;
  if (!dbPath) {
    console.error('DATABASE_PATH is required (e.g. /tmp/basis-check.db). Refusing to guess.');
    process.exitCode = 2;
    return;
  }

  if (options.apply && !options.wordingKey?.trim()) {
    console.error(
      `refused: missing_wording_key: --apply requires an explicit --wording-key (known consent keys: ${consentWordingKeys().join(', ')})`,
    );
    process.exitCode = 2;
    return;
  }
  if (options.wordingKey && !packForConsentWordingKey(options.wordingKey.trim())) {
    console.error(
      `refused: unknown_wording_key: ${JSON.stringify(options.wordingKey.trim())} is not in the wording registry ` +
        `(known consent keys: ${consentWordingKeys().join(', ')})`,
    );
    process.exitCode = 2;
    return;
  }

  const filters: BackfillFilters = {
    tenant: options.tenant,
    jurisdiction: options.jurisdiction,
    wordingKey: options.wordingKey,
  };

  if (!options.apply) {
    const db = new Database(dbPath, { readonly: true });
    try {
      const groups = reportEmptyConsentKeys(db, filters);
      const total = groups.reduce((sum, group) => sum + group.count, 0);
      if (options.json) {
        console.log(JSON.stringify({ mode: 'report', totalEmptyConsentKey: total, groups }, null, 2));
      } else {
        console.log('consent-key backfill report (report-only, nothing written)');
        console.log(`database: ${dbPath}`);
        for (const group of groups) {
          console.log(
            `tenant=${group.tenant} jurisdiction=${group.jurisdiction} pack_consent_key=${group.packConsentKey ?? '(none)'} ` +
              `empty_consent_key=${group.count} oldest_created_at=${group.oldestCreatedAt ?? '(none)'} newest_created_at=${group.newestCreatedAt ?? '(none)'}`,
          );
        }
        console.log(`total_empty_consent_key=${total} across ${groups.length} group(s)`);
      }
    } catch (error) {
      if (error instanceof BackfillRefusedError) {
        console.error(`refused: ${error.code}: ${error.message}`);
        process.exitCode = 2;
      } else {
        throw error;
      }
    } finally {
      db.close();
    }
    return;
  }

  const db = new Database(dbPath);
  try {
    const result = applyConsentKeyBackfill(db, { ...filters, maxRows: options.maxRows, iMeanIt: options.iMeanIt });
    if (options.json) {
      console.log(JSON.stringify({ mode: 'apply', action: 'backfill', ...result }, null, 2));
    } else {
      console.log(`consent-key backfill apply (action=backfill, not a fresh consent)`);
      console.log(`database: ${dbPath}`);
      console.log(`wording_key=${result.wordingKey} jurisdiction=${result.jurisdiction}`);
      for (const group of result.groups) {
        console.log(`tenant=${group.tenant} jurisdiction=${group.jurisdiction} rows_backfilled=${group.rowCount} action=backfill`);
      }
      console.log(`total_rows_backfilled=${result.totalActed} remaining_empty_consent_key=${result.remainingEmpty}`);
    }
  } catch (error) {
    if (error instanceof BackfillRefusedError) {
      console.error(`refused: ${error.code}: ${error.message}`);
      process.exitCode = 2;
    } else {
      throw error;
    }
  } finally {
    db.close();
  }
}

try {
  main();
} catch (error) {
  console.error(`consent-key backfill failed: ${(error as Error).message}`);
  process.exitCode = 1;
}
