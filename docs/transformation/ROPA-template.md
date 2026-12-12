# Record of Processing Activities (ROPA) — template

> **Template.** Replace every `{{placeholder}}`. Delete rows that do not apply and
> add rows for any new processing. This template is designed for LeadJin's
> per-tenant data model (L1.10, migration `0002_pdpl_workspace_data_model`):
> people data is stored per customer workspace, retention is a per-tenant
> setting, and the opt-out list holds only a keyed hash.

**Document owner:** `{{DPO / legal contact}}`
**Version:** `{{0.1}}`  **Effective:** `{{YYYY-MM-DD}}`  **Next review:** `{{YYYY-MM-DD}}`
**Controller(s):** `{{legal entity, address, contact}}`
**Processor (LeadJin):** `{{legal entity, address, contact}}`

---

## 1. Scope and definitions

- **Processing activities covered:** lead discovery and enrichment, CRM storage,
  outreach preparation and sending, reply handling, reporting, and the
  retention/opt-out machinery described below.
- **Data subjects:** prospective customers, partners, and anyone who contacts
  LeadJin or a customer.
- **Workspaces / tenants:** each customer account is a `client_workspaces` row.
  People data is written with a `tenant_id` and is never shared between
  tenants. There is no cross-tenant people pool.

## 2. Processing activities

| # | Purpose | Data categories | Data subjects | Source | Legal basis (PDPL) | Recipients | Where stored | Retention |
|---|---------|-----------------|---------------|--------|--------------------|-----------|-------------|-----------|
| 1 | Lead discovery and enrichment | Name, title, company, domain, business email, business phone, city, region, country | Prospective contacts | Public sources, customer brief, `{{source}}` | `{{consent / legitimate interest — per jurisdiction}}` | `{{enrichment provider}}` | `workspace_people` in the customer's tenant | `{{tenant retention_days, default 90}}` days, then deleted by the retention job |
| 2 | CRM and sales tracking | Same as row 1 plus lead status, scores, activity notes | Prospective contacts | Customer input, enrichment | `{{...}}` | `{{CRM provider}}` | `leads` (sales record, tenant-scoped) | `{{policy}}` |
| 3 | Outreach preparation and sending | Email/phone, message content, reply text | Contacts, their employers | Customer and prospect | `{{consent / legitimate interest}}` | `{{email transport, {{provider}}}}` | `email_queue`, `outreach_messages` (tenant-scoped) | `{{policy}}` |
| 4 | Opt-out and suppression | Only a keyed hash of the normalized email address (`opt_outs.email_hash`), tenant ID, timestamp | Contacts (addresses) | Prospect reply, customer request, DSAR | `{{consent withdrawal / legal obligation}}` | None | `opt_outs` in the customer's tenant | Indefinite — an opt-out is not deleted by retention |
| 5 | Retention and deletion auditing | Tenant ID, run timestamp, number of rows deleted | None (operational) | System | `{{legal obligation / legitimate interest}}` | None | `retention_runs` | `{{policy}}` |
| 6 | Data subject requests | Request ID, lead/contact reference, action, audit event | Data subject | Data subject | `{{legal obligation}}` | `{{support provider}}` | `privacy_requests` and audit tables (tenant-scoped) | `{{policy}}` |

## 3. What is stored, and what is deliberately not

- **People records** live only in the requesting workspace:
  `workspace_people(tenant_id, name, title, company, domain, email, phone, city,
  region, country, source, created_at, updated_at, retention_expires_at)`.
  `region` is derived from the country (`{{SA → GCC, EG → MENA, US → NAM,
  unknown → UNSPECIFIED}}`), so the same country always maps to one region.
- **Opt-outs** store `opt_outs(tenant_id, email_hash, created_at)` where
  `email_hash = HMAC-SHA256(key, normalized_email)`. The address itself is not
  stored, and the key is held outside the database
  (`{{LEADJIN_OPT_OUT_KEY / KMS}}`). An opt-out does not require a person row
  and is never deleted by the retention job, so a deleted person remains
  blocked.
- **No shared people table.** People rows carry `tenant_id` and are addressed
  only with that tenant's scope. `{{Note: the legacy shared pool and the
  unhashed suppression list are removed/retired in {{lane or date}}; until
  then they are legacy exceptions listed in the L1.10 report.}}`
- **Minimization:** no free-text notes about a person in the opt-out list; no
  address, no reason, no ID beyond the hash.

## 4. Retention and deletion

- Per-tenant setting: `client_workspaces.retention_days` (default `90`).
- Each `workspace_people` row carries `retention_expires_at`, computed at insert
  from the tenant's setting and the insertion time.
- The retention job (`runRetention`) deletes people rows whose expiry has passed,
  per tenant, and records each run (start, finish, rows deleted) in
  `retention_runs`. It is idempotent and uses an injectable clock for testing.
- **Opt-outs survive deletion.** Deleting a person never deletes their
  `opt_outs` row.
- Deletion is per tenant; a tenant cannot read or delete another tenant's rows.

## 5. Data subject rights

- **Access / deletion / correction:** requests are logged in `privacy_requests`
  and executed through the app's DSAR flow, tenant-scoped. The operator or the
  customer's authorized agent can submit them.
- **Withdrawal of opt-out:** only the tenant (or its authorized agent) can
  remove an `opt_outs` row, and the removal is auditable.
- **Response time:** `{{e.g. 30 days}}`.

## 6. Transfers, sub-processors and security

- **Sub-processors:** `{{list: enrichment, email transport, hosting, backups}}`
  with country and purpose. `{{transfer mechanism}}` for any transfer outside
  `{{country}}`.
- **Security:** tenant-scoped queries, keyed hashing for opt-outs,
  `{{encryption at rest / in transit}}`, access control `{{...}}`,
  `{{audit logging}}`.
- **Backups:** `{{scope, retention, restoration drill}}`. Backups contain the
  same tenant-scoped data and the same retention rules.
- **Breach:** notify `{{authority / customers}}` within `{{...}}`.

## 7. Review

Review this ROPA on material change (new purpose, new sub-processor, new
country, retention change) and at least annually. Record the review here.

| Date | Version | Change | Reviewer |
|------|--------|--------|---------|
| `{{date}}` | `{{version}}` | `{{change}}` | `{{name}}` |