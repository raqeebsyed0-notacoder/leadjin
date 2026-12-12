# LeadJin retention — runbook (L2.5)

The retention pass is driven by each tenant's country rule pack (`rulePacks.ts`),
not by a per-tenant day count. SA keeps data 365 days, AE 180, and so on for
every pack that ships. A tenant whose jurisdiction has no pack (or no jurisdiction
set) refuses the whole run and is named; the runner never defaults to a country.

## State on this branch

- Runner: `app/src/db/retentionRunner.ts` (pack resolution at
  `app/src/db/retentionRunner.ts:170`, cutoff at `:113`, audit insert at `:258`).
- CLI: `app/scripts/retention-cli.ts`. **Dry run is the default.** `--apply` is
  required to delete anything.
- Schema: migrations `0004_tenant_jurisdiction` (tenant country setting) and
  `0005_retention_audit` (one row per run per tenant) must be applied before the
  runner will run. An unmigrated database is refused, not guessed at.
- The timer units in this directory are **not installed and not enabled**.
  Installation needs separate approval.

## One-time setup (operator, after merge)

1. Install dependencies in `app/` (`npm ci`).
2. Apply the schema: `npm run db:migrate` from `app/`.
3. Set each tenant's jurisdiction in `client_workspaces.jurisdiction` (ISO 3166-1
   alpha-2, e.g. `SA`, `AE`). This column is new and no writer ships yet; a tenant
   with it NULL or unknown makes the runner refuse the whole run by design.
4. Dry run against a copy first:
   `DATABASE_PATH=/path/to/leadjin.db npm run db:retention` (from `app/`).
   It writes nothing.

## Install the timer (separate approval — do not run on this branch)

User units, so they run as the logged-in user:

```sh
mkdir -p ~/.config/systemd/user
cp work/leadjin/lane-L2.5/docs/transformation/ops/leadjin-retention.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now leadjin-retention.timer
systemctl --user list-timers leadjin-retention.timer
journalctl --user -u leadjin-retention.service -n 50
```

The service's `DATABASE_PATH` points at the repo-local `app/leadjin.db`. Point it
at the runtime database (and confirm the path/permissions) before installing in
any environment that is not this workspace.

## Verify a real run

```sh
systemctl --user start leadjin-retention.service
journalctl --user -u leadjin-retention.service -n 50 --no-pager
```

Expect one line per tenant with `jurisdiction`, `pack`, `window`, `considered`
and `deleted`/`would delete`, and one `retention_audit` row per tenant per run
when `--apply` was used. A refusal exits 1 and writes nothing; check the journal
for the named tenant rather than treating a non-zero exit as noise.

## What it does not touch

`leads`, `opt_outs`, `email_queue`, `email_sequences`, `outreach_messages`,
`leads`-side tables and every other table are outside this runner. It deletes
only `workspace_people` rows past the pack window. Opt-outs are never deleted, so
deleting a person never revives the right to contact them. `client_workspaces.retention_days`
is legacy and is not read by the runner.