# L11.2 — PDPL basis/purpose contract mismatch (LeadJin)

Branch `transform/L11.2`, commit `5fb2d27`, base `f07762c` (`origin/transform/integrated`).
Worktree: `/home/euphoria/euphoria-v2/work/leadjin/lane-L11.2`. Scratch DB, loopback only,
no real mail, no port 3001, no secrets.

## 1. Reproduction (before)

Acceptance report `work/leadjin/lane-L9.8/docs/transformation/evidence/acceptance/report.md`,
Step 5, on the same base commit:

- `POST /api/pdpl/basis` with a consent basis and `purpose:"reach"` → `200 ok`
  `{"ok":true,"contact_id":"…"}`
- `POST /api/email/queue` for the same lead → `409`
  `{"error":"address_blocked","code":"pdpl_purpose_not_permitted","reason":"purpose_not_permitted"}`

Root cause in code: `recordBasis` stored any supplied `purpose`
(`reach|service|enrichment`) independently of the basis, while the queue derives the
required purpose from the channel (`email → service`, `reach → reach`,
`pdplGate.ts purposeForChannel`). A consent basis labelled `reach` could never satisfy
the email gate, so the lawful action dead-ended at a 409 the user could not act on.

Second defect found while proving the fix: the basis route returned `200` even when
`recordBasis` refused (`res.json(recordBasis(...))`), so a refusal looked like success.

## 2. Vocabulary table

| Item | Written | Read | Agree |
|---|---|---|---|
| basis `given`/`found` | `rulePacks.ts` `Basis`; `pdplGate.ts` `BASIS_VALUES`, `recordBasis` | `checkSendAllowed`, `assertSendAllowed` | yes |
| purpose `reach`/`service` | `pdplGate.ts` `SEND_PURPOSES`, `requiredPurposeForBasis`, `recordBasis` | `checkSendAllowed` (`row.purpose !== purpose`), queue via `purposeForChannel` | yes after fix |
| purpose `enrichment` | was `pdplGate.ts` `VALID_PURPOSES`; it is a data purpose in `purposeGate.ts` | nothing in the send path | no — not a send purpose; now refused at record time with the value that works |
| queue purpose | `server.ts` `/api/email/queue` → `assertEmailSendable` → `purposeForChannel` | `checkSendAllowed` | yes |
| UI labels | `crm/compliance.tsx` read-only block (basis type only) | API | no UI write path exists; the product vocabulary is the API. After fix the server refusal names the required purpose and the block surfaces the reason code |

Decision: basis (`given`/`found`) and purpose (`reach`/`service`) stay separate — that is
the true design — but a submitted basis must name the purpose its basis authorises.
`given → service`, `found → reach`. `enrichment` is a data-processing purpose, not a send
purpose, and is refused with an actionable message.

Alternative if the product wants enrichment as a send basis: add an `enrichment` channel
to the rule packs and a mapping in `purposeForChannel`. That is a product decision, not
made here. Related consequence: AE allows only consent, which authorises service, so an
AE reach send is now refused on purpose (it would previously have passed with a `given`
basis labelled `reach`).

## 3. Fix

- `app/src/services/pdplGate.ts`: exported `SEND_PURPOSES` and `requiredPurposeForBasis`;
  `recordBasis` derives the purpose from the basis, rejects `enrichment`, and rejects any
  purpose contradicting the basis with `422 purpose_inconsistent` plus an actionable
  message; the gate's `purpose_not_permitted` carries recorded-vs-required purposes.
- `app/server.ts`: `/api/pdpl/basis` returns `422` with the refusal body instead of `200`;
  `/api/email/queue` 409 now includes a `message` naming the recorded purpose, the required
  `service`, and the two ways to act.
- `app/tests/pdpl-basis-purpose.test.ts` + `app/vitest.l112.config.ts`: end-to-end guard
  (register → lead → set basis → queue → 200 with a queue row) plus negatives.
- `app/tests/pdpl-rule-packs.test.ts`: the AE fixture encoded the old coupling (`given` +
  `purpose:'reach'`); it now uses `service`, and AE reach assertions expect
  `purpose_not_permitted`.

## 4. Proof

- Guard: `npx vitest run --config vitest.l112.config.ts` → **4 passed / 4**, exit 0.
- `npx tsc --noEmit` → **exit 0**, no errors.
- `npm run test:isolated` → **NOT green**. The last full run reported 27 failed files /
  116 failed tests (618 total). An earlier full run after the production fix showed only
  1 failing file (`pdpl-rule-packs`, 4 tests) — that fixture encoded the old contract and
  was partially updated (15/16 at last check; one stale tenant-override expectation was
  not completed before this report). The remaining 26-file failure set was not triaged and
  is not claimed as pre-existing or as caused by this change. Do not merge on the strength
  of this report.

## 5. Negative cases (guard, green)

- No basis → `409 pdpl_no_basis`.
- `given` + `purpose:'reach'` → `422 purpose_inconsistent`, nothing stored, queue still refuses.
- Legacy row with the wrong purpose → `409 pdpl_purpose_not_permitted`, message names `reach`
  and `service` and tells the operator to record a basis with `service` or queue for reach.

## 6. Not done / risks

- Full `test:isolated` is not green; the 27-file run was not triaged.
- The UI still has no basis-write path (the compliance block is read-only), so an operator
  sets a basis through the API. A UI form that asks for basis and purpose is remaining product work.
- No push, no live DB, no real send, no secret in output.