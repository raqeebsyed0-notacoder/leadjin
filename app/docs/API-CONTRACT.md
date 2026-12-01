# API contract — the parts the UI depends on

## Null vs zero

| Field | Meaning of `null` | Meaning of `0` |
|---|---|---|
| `costPerLead` (`GET /api/jin/board`) | accounting row or lead count unknown; do not display a number | credits used is really 0 |
| `value` (`GET /api/leads`) | no invoice row exists for the lead | invoices exist and sum to 0 |
| `industry` | no source for this company supplied an industry | not applicable (industry is never numeric) |
| `industry_source` | the value has no recorded origin | not applicable |
| `lead_score`, `vision_2030_score`, `watan_score` | not scored | a real score of 0 |

The UI renders an em dash (`—`) for `null`; it never renders `0` in its place.

## `GET /api/analytics/stats`

Query: `range=7|30|90|all` (default `30`), or legacy `from`/`to` (ISO strings).

- Every figure (`summary`, `funnel`, `emailStats`, `visionStats`) is filtered by the same window.
- Response includes `range: { requested, from, to, days }` echoing the applied window.
- An unknown `range` returns `400 { error }` instead of silently ignoring it.

## `POST /api/leads/sync`

Body: `{ leads: Lead[] }`, max 500 rows.

- Each row needs `company` or `name`; an `email` present must look like an address. Invalid rows are counted in `rejected` and listed (first 25) in `rejected_rows[]`.
- Identity is deduplicated per user: same domain (else company) plus the same person is a duplicate and is counted in `skipped_duplicates`, not written twice.
- Response: `{ status, synced, skipped_duplicates, rejected, rejected_rows }`.

## `POST /api/leads/upload-csv`

`multipart/form-data` with a `.csv` file part.

| Condition | Status | `code` |
|---|---|---|
| not multipart | 400 | — |
| file part MIME is not CSV/text | 415 | `UNSUPPORTED_MEDIA_TYPE` |
| binary content (NUL bytes) | 415 | `UNSUPPORTED_MEDIA_TYPE` |
| more than 10,000 data rows | 413 | `TOO_MANY_ROWS` |
| body larger than 10 MB | 413 | `FILE_TOO_LARGE` |
| empty / no data rows | 400 | — |

## `POST /api/leads/upload-csv/confirm`

Body `{ uploadId, columnMapping?, enrichEnabled? }`.

- Idempotent: confirming the same `uploadId` twice returns the first result with `replayed: true`; it does not import twice.
- Response: `{ imported, enriched, failed, duplicates, replayed? }`.

## `GET /api/leads`

Returns the caller's leads with `value` (invoice sum) and `watan_score`. Rows carry `dedupe_key` and `industry_source` for traceability.

## `GET /api/jin/board`

Returns `{ leads: [{ leadId, company, industry, status, icpFit, costPerLead }], leadCount, costPerLead }`.
`icpFit` = `0.6 × vision_2030_score + 0.4 × lead_score` when both exist, the single stored score when one exists, `null` when neither exists.
