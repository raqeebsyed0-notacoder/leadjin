# Data Processing Agreement (DPA) — template

> **Template.** Replace every `{{placeholder}}` and have it reviewed by legal
> before use. This template accompanies LeadJin's per-tenant PDPL data model
> (L1.10): people data is stored per customer workspace, retention is a
> per-tenant setting, and opt-outs are stored only as keyed hashes.

**Data processing agreement** between

- **Controller:** `{{controller legal entity, address, contact}}`
  ("the Customer")
- **Processor:** `{{processor legal entity, address, contact}}`
  ("LeadJin")

Effective date: `{{YYYY-MM-DD}}`  Version: `{{1.0}}`

## 1. Subject matter, duration, nature and purpose

1.1 This Agreement governs LeadJin's processing of personal data on behalf of
the Customer when the Customer uses the LeadJin service, including lead
discovery, enrichment, CRM storage, outreach preparation/sending, reply
handling, reporting and the retention/opt-out machinery.

1.2 Duration: from the Effective Date until the end of the Customer's account
or until this Agreement is terminated, whichever is earlier, subject to
{{retention/legal obligations}}.

1.3 Nature and purpose: `{{provide the LeadJin service to the Customer}}`.

1.4 Personal data categories: contact details (name, business email, business
phone, title, company, domain, city, country, region), account and
authentication data, message content, and operational data. Special category
data: `{{none / describe}}`.

1.5 Data subjects: the Customer's prospective customers, partners, and contacts
who interact with either party.

## 2. Roles and lawful basis

2.1 The Customer is the controller and decides the purposes and essential
means of processing. LeadJin is a processor and processes only on the
Customer's documented instructions, unless required to do so by law.

2.2 The Customer is responsible for the lawful basis for its processing,
including any consent or other basis required under `{{applicable law, e.g.
Saudi PDPL}}`.

2.3 LeadJin will process personal data only in the territories and for the
purposes described in this Agreement and the Customer's instructions.

## 3. Per-tenant data handling (LeadJin implementation)

3.1 **Workspace isolation.** Each customer account is a workspace
(`client_workspaces`). People data is stored with a `tenant_id` and is never
placed in a shared people pool. LeadJin will not make one customer's people
data available to another customer.

3.2 **Retention.** The Customer may set a retention period per workspace
(`retention_days`, default `{{90}}` days). LeadJin's retention job deletes
people rows past their per-row expiry and records each run in
`retention_runs` (tenant, timestamps, rows deleted). Deletion is automatic and
repeatable; the job is idempotent.

3.3 **Opt-outs.** LeadJin keeps a minimal opt-out list
(`opt_outs`) that stores only a keyed hash
(`HMAC-SHA256` of the normalized address) per workspace, plus a timestamp. The
address itself is not stored. An opt-out is not deleted by retention, so a
person whose record has been deleted remains blocked. Only the Customer (or an
authorized agent) can remove an opt-out, and removal is auditable.

3.4 **Minimization.** LeadJin collects only what the service needs for the
purposes in section 1. It does not sell personal data or use it for its own
purposes except `{{security/fraud/legal compliance}}`.

## 4. Customer instructions and changes

4.1 LeadJin will process personal data only on the Customer's documented
instructions, including transfers, unless required by law; in that case
LeadJin will notify the Customer unless law prohibits notice.

4.2 The Customer may update its instructions (including retention settings and
opt-out removals) through the service or in writing. LeadJin will implement
them without undue delay.

4.3 If an instruction infringes law, LeadJin will notify the Customer before
processing where lawful.

## 5. Security measures

5.1 LeadJin will implement appropriate technical and organizational measures,
including as relevant: tenant-scoped access control, encryption in transit
`{{TLS}}` and at rest `{{}}`, keyed hashing for opt-outs, key management
`{{}}`, access logging, vulnerability management, and staff confidentiality.

5.2 LeadJin will notify the Customer without undue delay, and in any event
within `{{24/48}}` hours, after becoming aware of a personal data breach
affecting the Customer's data, and will provide information reasonably required
to meet the Customer's breach-notification obligations.

5.3 LeadJin will assist the Customer in responding to data subject requests
(access, rectification, erasure, restriction, portability, objection) and in
conducting impact assessments, taking into account the processing.

## 6. Sub-processors

6.1 The Customer authorizes LeadJin's sub-processors listed in
`{{sub-processor list / annex}}` (e.g. enrichment, email transport, hosting,
backups), subject to equivalent data protection obligations.

6.2 LeadJin will give the Customer `{{30}}` days' notice of intended new
sub-processors, with a right to object on reasonable data protection grounds.

6.3 LeadJin remains liable for its sub-processors' performance.

## 7. Transfers

7.1 Any transfer of personal data outside `{{country/territory}}` will be
protected by `{{adequacy decision / SCCs / other mechanism}}` and will be
minimized.

## 8. Deletion and return

8.1 On termination, LeadJin will, at the Customer's choice, delete or return
the Customer's personal data and delete existing copies, except where retention
is required by law `{{and for backups within {{backup retention}}}}`.

8.2 The retention/opt-out model continues for as long as the Customer's account
exists; on deletion of the account, LeadJin will delete or return the data per
the Customer's instruction and will delete opt-out records only on the
Customer's instruction (an opt-out may need to be retained to prevent future
contact where law requires).

## 9. Audits and assistance

9.1 The Customer may audit LeadJin's compliance with this Agreement no more
than `{{once per year}}`, subject to confidentiality and security, or on
reasonable suspicion of a breach.

9.2 LeadJin will provide information necessary to demonstrate compliance and
will cooperate with regulators.

## 10. Liability and governing law

10.1 Liability is governed by `{{contract terms / applicable law}}`, subject to
`{{caps}}`.

10.2 This Agreement is governed by the laws of `{{jurisdiction}}`, with
dispute resolution `{{courts/arbitration}}`.

10.3 If any clause is unenforceable, the rest remains in force.

## 11. Signatures

| Controller | Processor |
|-----------|-----------|
| Name: `{{}}` | Name: `{{}}` |
| Title: `{{}}` | Title: `{{}}` |
| Signature: `{{}}` | Signature: `{{}}` |
| Date: `{{}}` | Date: `{{}}` |