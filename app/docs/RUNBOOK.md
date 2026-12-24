# LeadJin runbook
Deploy: only on Raqeeb go. Build npm ci, typecheck server+app, npm test, npm run build. Record commit, backup DB copy, restore drill counts before migration.
Rollback: previous commit/image, DB backup restore, workers paused, suppression data never rolled back.
Restore: copy backup to scratch, integrity_check, table/row counts vs source, boot scratch port health, then decide.
Failure modes: model_not_configured connect user Nous/API/local; provider health names payer; hunt job poll stages; tenant leak stop; key in log stop rotate; live send PDPL counsel+approval gate; local model user endpoint only.
Observability: /api/health, /api/health/provider, structured logs correlation id, alert owner named in ops roster, backup failure alert.
