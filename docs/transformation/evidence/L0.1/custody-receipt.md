# L0.1 — DB custody receipt (restore drill)

Lane: L0.1 (plan §12) · Wave W0 · Date: 2026-12-09 · Status: **done, owner countersign pending (batched to 19.5)**
Method: read-only. Originals were never opened for writing; every read used a copy. Both originals' mtimes are unchanged after the drill.

## Source 1 — pre-reset runtime DB backup (D7, LJ-029)
- Path: `/home/euphoria/euphoria-v2/work/leadjin/backups/pre-wipe-20261209T045921.db`
- Size: 2,478,080 bytes · mtime: 2026-12-09 04:59:21 +0300
- sha256: `8e04bcf8d254c510111efddd2c68f76bbec57a4586f3a47a4a151882ea9dce82`
- Copy sha256 (must equal): `8e04bcf8d254c510111efddd2c68f76bbec57a4586f3a47a4a151882ea9dce82` ✔
- `PRAGMA integrity_check`: **ok** · tables: 54

## Source 2 — original production DB
- Path: `/home/euphoria/LEADJIN COMPLETE FOLDER/LEADJIN SEPERATE BUSINESS MODULE/leadjin/leadjin/data/leadjin.db` (reached in-product via the `app/data/leadjin.db` symlink)
- Size: 13,729,792 bytes · mtime: 2026-07-22 12:54:01 +0300
- sha256: `c70e4b168de1ff43d340e8b4da952e1e1b2cbc39bbfa7077946eaae438b1f086`
- Copy sha256 (must equal): `c70e4b168de1ff43d340e8b4da952e1e1b2cbc39bbfa7077946eaae438b1f086` ✔
- `PRAGMA integrity_check`: **ok** · tables: 38

## Expected vs measured
| Figure | Expected (plan / README / AGENTS) | Measured | Verdict |
|---|---|---|---|
| Runtime leads | README (28 Nov) 396; AGENTS says reset to 0 on 2026-12-09 | **787** | Pre-reset backup holds data; README figure stale |
| Runtime users | README 332 | **422** | Pre-reset backup holds data; README figure stale |
| Prod leads | 867 (plan) | **867** | Match |
| Prod signals | 8,333 (plan) | **8,333** | Match |
| Prod users | 3 (AGENTS) | **3** | Match |

## Per-table counts — runtime pre-wipe (54 tables)
activity_log 791 · autopilot_runs 0 · bookings 0 · company_cache 199 · crawl_jobs 356 · credit_transactions 438 · decision_inbox 0 · domain_patterns 0 · email_events 5 · email_queue 6 · email_sequences 0 · email_templates 2 · employee_work_log 27 · enrichment_cache 0 · google_tokens 2 · harvest_jobs 0 · inbox_poll_state 0 · inbox_seen_messages 0 · intent_signals 34 · invoices 0 · jin_daily_metrics 0 · jin_kpi_tracking 0 · jin_outreach_history 0 · jin_performance_snapshots 0 · jin_stakeholder_cache 0 · jin_stakeholder_notes 0 · jin_telegram_config 1 · lead_merge_log 0 · lead_outcomes 0 · lead_replies 77 · leads 787 · mail_accounts 0 · memory_audit 0 · outreach_basis 7 · outreach_basis_audit 7 · outreach_messages 143 · password_reset_tokens 3 · person_cache 332 · product_memory 0 · proposals 2 · public_booking_tokens 0 · public_form_submissions 0 · public_forms 0 · sequence_enrollments 0 · service_catalog 0 · sessions 445 · sqlite_sequence 20 · suppression_list 1 · users 422 · verification_proof 0 · verification_records 8 · wa_enrollments 0 · wa_sequences 0 · whatsapp_messages 0

## Per-table counts — prod original (38 tables)
activity_log 25 · bookings 1 · company_cache 114 · crawl_jobs 356 · credit_transactions 2 · domain_patterns 0 · email_events 8 · email_queue 10 · email_sequences 8 · email_templates 55 · employee_work_log 922 · enrichment_cache 0 · google_tokens 0 · intent_signals 8333 · invoices 0 · jin_chat_messages 60 · jin_daily_metrics 0 · jin_kpi_tracking 0 · jin_outreach_history 0 · jin_performance_snapshots 0 · jin_stakeholder_cache 0 · jin_stakeholder_notes 0 · lead_replies 29 · leads 867 · outreach_messages 1 · password_reset_tokens 0 · person_cache 150 · proposals 0 · sequence_enrollments 9 · service_catalog 0 · sessions 16 · sqlite_sequence 19 · suppression_list 2 · users 3 · verification_proof 0 · wa_enrollments 0 · wa_sequences 0 · whatsapp_messages 0

## Notes for later lanes
- The pre-reset runtime DB carries `person_cache` 332 and `jin_stakeholder_cache` 0 — the shared-people tables LJ-049/L1.10 must remove.
- `harvest_jobs` exists in the pre-reset runtime DB (0 rows) — schema already present at that date; confirms the async-harvest feature predates the reset.
- Restore copies live at `/tmp/lj-l0.1-restore/` for this session only; the durable copies are the two originals above (do not modify).

## Owner countersign (batched to 19.5)
Owner confirms: this is the pre-reset runtime backup to use (D7), and the production DB above is the archive source for L7.6/L0.9. Checksums and the restore drill are verified automatically here; the signature is a quality review only.
