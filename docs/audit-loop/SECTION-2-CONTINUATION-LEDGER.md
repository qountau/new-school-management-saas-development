# SECTION 2 — CONTINUATION LEDGER
### Payments, fees and financial integrity — permanent work record

> This ledger is the **source of truth** for Section 2 across sessions, context resets and model
> changes. The narrative evidence lives in `docs/audit-loop/SECTION-2-CYCLE-R1.md` (preserved, not
> overwritten). An issue is only `VERIFIED` when a command was actually executed and its result
> inspected — never because code was edited or a test was written.

---

## A. Execution baseline

| Field | Value |
|---|---|
| Repository | `https://github.com/qountau/new-school-management-saas-development.git` |
| Session date (UTC) | 2026-12-04 14:51 UTC |
| Starting branch | `arena/d5b46d4e-new-school-management-saas-dev` |
| Starting HEAD SHA | `f502147a0da7e51d1f4bb6cdb922301535fefe2e` |
| Latest `origin/master` SHA | `cf6fa5ec6b7f29b4befb86131745c22d463ab0ef` (PR #33 merged) |
| Relationship to master | `git diff --stat HEAD origin/master` → **empty**; branch tree is identical to master. The 10 extra commits in master are merge commits only. **Nothing is missing; no reset/rebase performed.** |
| Node / npm | `v22.22.3` / `10.9.8` (`package.json` engines: `22.x`) |
| Database | Disposable local **PostgreSQL 16.16** on `127.0.0.1:55432`, owner `postgres`, app role `authenticated`, runtime login `shuledesk_app_test` (LOGIN, NOINHERIT, `SET`-only memberships, no superuser/BYPASSRLS) |
| Migrations | **90** (89 baseline + `20261203000046_money_integrity_overpayment_and_idempotency.sql`) |
| Test baseline at session start | `test:db` 346/346, unit 245/245, `test:auth` 13/13, `test:storage` 9/9, `test:migrations` 39+51, populated 2/13/8, `check:rls` pass, `audit:rls` pass, typecheck pass, build pass, **`lint` FAIL (1 error)** |
| Completed cycles | Section 1 Cycles R4–R12 (merged PR #32). Section 2 Cycle **R1** (S2-001…S2-008, merged PR #33). |

### Session start-up routine (perform at the beginning of EVERY session)
1. Read this ledger end-to-end.
2. `git rev-parse HEAD`, `git rev-parse origin/master`, `git status --short --branch`, `git fetch origin`.
3. Confirm each row below marked `VERIFIED` still has its fix present in the tree **and** its
   regression test passing. If either is gone, set the status to `OPEN` and reopen it with evidence.
4. Identify the first row whose status is not `VERIFIED` / `OWNER_ACTION_REQUIRED` /
   `BLOCKED_ENVIRONMENT` / `NOT_A_DEFECT_WITH_EVIDENCE`, and resume there.
5. Append a new entry to §C when the cycle ends.

---

## B. Issue register

Statuses: `OPEN` · `IN_PROGRESS` · `FIXED_UNVERIFIED` · `VERIFIED` · `BLOCKED_ENVIRONMENT` ·
`OWNER_ACTION_REQUIRED` · `NOT_A_DEFECT_WITH_EVIDENCE`

### S2-001 — over-payment was destroyed instead of preserved
| Field | Detail |
|---|---|
| Severity | **High** |
| Original problem | Two online orders could compete for one invoice. The losing settlement raised `22023 exceeds the outstanding balance` **before** `record_unmatched_payment()` ran, so a genuine charge vanished: `unmatched_payments=0`, order stuck `pending`. A second trap: `unmatched_payments_reason_check` had no label for an over-payment, so it then failed `23514`. |
| Affected files | `db/migrations/20261203000046_...sql`, `src/lib/payments/webhook.ts` |
| Root cause | No one-open-order-per-invoice constraint; over-payment had no legal queue reason; the queue write was ordered after a raising allocation call. |
| Remediation | Partial unique index `gateway_orders_one_active_per_invoice`; per-invoice advisory lock; idempotent reuse for an identical amount; explicit supersede (`expired` + `cancel` event) for a different amount; over-payment routed to `unmatched_payments` as `over_payment`; reason vocabulary extended. |
| Regression test | `tests/db/section2-money-integrity.test.mjs` → "S2-001 …" (3 tests) |
| Verification | `npm run test:db` → **346/346 pass** (2026-12-04). Harness `​.cache/s2-overpay2.mjs`: `unmatched=1 reason=over_payment`, `payments=1`, order `paid/over_payment_held_for_review`. |
| Commit | `024e5a4` |
| Status | **VERIFIED** |

### S2-002 — idempotency key reuse across invoices reported success
| Field | Detail |
|---|---|
| Severity | **Medium** |
| Original problem | The replay branch matched student + amount but not the invoice, so reusing a key on a second invoice returned the first payment id while invoice #2 was never credited. |
| Affected files | `db/migrations/20261203000046_...sql` (`record_payment`) |
| Root cause | Incomplete replay identity: allocation target not part of the comparison. |
| Remediation | Replay requires the existing payment to be allocated to the requested invoice, else `22023`. Legitimate identical retries still return the original id. |
| Regression test | `tests/db/section2-money-integrity.test.mjs` → "S2-002 …" (2 tests, incl. positive control) |
| Verification | `npm run test:db` 346/346. `​.cache/s2-idem-late.mjs`: second invoice → `REJECTED 22023`; partial 40 000 + 60 000 exact; balance 0.00. |
| Commit | `024e5a4` |
| Status | **VERIFIED** |

### S2-003 — invoice status design decision
| Field | Detail |
|---|---|
| Severity | — |
| Original problem | A candidate "invoice never becomes paid" finding. |
| Affected files | `db/migrations/*` (`invoices_status_check`) |
| Root cause | `invoices.status ∈ {issued, void}` by design; settlement is **derived** from `invoice_balances`. Writing `'paid'` raises `23514` and breaks the settlement path. |
| Remediation | None — the speculative trigger was removed and replaced with an explanatory block. |
| Regression test | Positive-path settlement tests (a regression would fail immediately) |
| Verification | `SELECT pg_get_constraintdef` on `invoices_status_check` = `CHECK (status = ANY (ARRAY['issued','void']))`. |
| Commit | `024e5a4` |
| Status | **NOT_A_DEFECT_WITH_EVIDENCE** — do not re-fix |

### S2-004 — school webhook secret fell back to `CRON_SECRET`
| Field | Detail |
|---|---|
| Severity | **Low/Medium** |
| Original problem | One shared secret authorised two trust boundaries (scheduled maintenance + provider-facing callback); neither could be rotated alone. |
| Affected files | `src/app/api/payments/azampay/webhook/route.ts`, `.env.example` |
| Root cause | `process.env.SCHOOL_WEBHOOK_SECRET ?? process.env.CRON_SECRET` |
| Remediation | Only `SCHOOL_WEBHOOK_SECRET`; unset → 503 (fail closed). |
| Regression test | `tests/db/section2-money-integrity.test.mjs` → "S2-004/S2-005 …" |
| Verification | `npm run test:db` 346/346; route source inspected (`??` fallback absent). |
| Commit | `25d36e7` |
| Status | **VERIFIED** |

### S2-005 — webhook body cap compared UTF-16 units
| Field | Detail |
|---|---|
| Severity | **Low** |
| Original problem | `rawText.length` counts code units, accepting up to ~2× the 64 KB byte cap. |
| Affected files | `src/app/api/payments/azampay/webhook/route.ts`, `src/app/api/payments/platform/webhook/route.ts` |
| Root cause | Wrong unit of measure for a byte limit. |
| Remediation | `Buffer.byteLength(rawText, "utf8") > MAX_BODY_BYTES` in both routes. |
| Regression test | `tests/db/section2-money-integrity.test.mjs` → byte-length assertions on both files |
| Verification | `npm run test:db` 346/346. |
| Commit | `25d36e7` |
| Status | **VERIFIED** |

### S2-006 — fractional online order amounts
| Field | Detail |
|---|---|
| Severity | **Low** |
| Original problem | `create_gateway_order()` accepted `0.01`; the provider checkout requires whole units, so the order could only fail later as a 500. |
| Affected files | `db/migrations/20261203000046_...sql` (`create_gateway_order` only) |
| Root cause | Whole-unit invariant enforced in TypeScript but not at the DB boundary. |
| Remediation | `p_amount <> trunc(p_amount)` → `22023`, **only** in `create_gateway_order`. Manual cash/bank payments keep fractional support (a first attempt wrongly added the guard to `record_payment`; the existing finance suite caught it and it was reverted). |
| Regression test | `tests/db/section2-money-integrity.test.mjs` → "S2-006 …" (incl. positive control) |
| Verification | `npm run test:db` 346/346; `finance integrity → payment is idempotent` (50000.10) passes, proving manual minor units still work. |
| Commit | `9f6b1c2` |
| Status | **VERIFIED** |

### S2-007 — a refunded payment still reported `paid`
| Field | Detail |
|---|---|
| Severity | **Medium** |
| Original problem | After a refund the order and the parent's `/pay/<token>` page still said "paid"; re-settling returned `{status:paid}` while crediting nothing; nothing recorded the provider's refund reference. |
| Affected files | `db/migrations/20261203000046_...sql` (`gateway_orders_status_check`, `settle_verified_gateway_order`, new `refund_payment`), `src/lib/payments/webhook.ts`, `src/app/pay/[token]/page.tsx`, `src/dal/payments.ts`, `src/lib/i18n/payments.ts` |
| Root cause | No refund state on the order; reversal not tied to the provider transaction; the settlement path treated any non-`paid` order as still settleable. |
| Remediation | `refunded` terminal state; `refund_payment(school, payment, provider_reference, reason)` requires `finance.approve_refund` + provider ref + reason, reuses the audited reversal path, moves settled orders to `refunded`, audits the reference; `settle_verified_gateway_order` **returns** `{status:'rejected', reason:'payment_refunded'}` (a `raise` would roll back its own evidence row) and `webhook.ts` maps it to 409; `refunded` added to the public page, order filter and en/sw copy. |
| Regression test | `tests/db/section2-money-integrity.test.mjs` → "S2-007 …" (3 tests) |
| Verification | `npm run test:db` 346/346. `​.cache/s2-refund-13.mjs`: order + public page `refunded`, audit `AZRF-9001`, re-settle → `{"status":"rejected","reason":"payment_refunded","terminal":true}`. |
| Commit | `cb58276`, `1af8df8` |
| Status | **VERIFIED** |

### S2-008 — manual-payment idempotency key rendered empty
| Field | Detail |
|---|---|
| Severity | **Low** |
| Original problem | `IdempotencyKey` started as `""` and was filled in `useEffect`; a submit that beat the effect posted `idempotency_key=""` and the server rejected the payment (`22023 Idempotency key is required`). **Measured: 0 payments created — not a duplicate hole.** |
| Affected files | `src/components/ui/Form.tsx` |
| Root cause | State initialised empty instead of eagerly. |
| Remediation | Lazy `useState(() => crypto.randomUUID())`; rotation only after a successful save (`stamp`). |
| Regression test | `tests/unit/idempotency-key-render.test.mjs` (2 tests, verified to fail when the guard is removed) |
| Verification | `npm test` 245/245; `​.cache/s2-dup-submit.mjs`: two blank-key submissions → 2 × `22023`, `payments created: 0`. |
| Commit | `03e9c7d` |
| Status | **VERIFIED** |

### S2-009 — lint red on `master` from the S2-008 edit
| Field | Detail |
|---|---|
| Severity | **Medium (change control)** |
| Original problem | While fixing S2-008 I removed the `eslint-disable-next-line react-hooks/set-state-in-effect` directive, so `npm run lint` failed with 1 error on `master` (`cf6fa5e`). The previous session's evidence step used `npm run lint 2>&1 \| tail -1`, which discards the exit status — a red gate was reported as clean. |
| Affected files | `src/components/ui/Form.tsx` |
| Root cause | (a) The suppression was deleted as "cleanup"; (b) evidence was gathered with a pipeline whose exit code came from `tail`, not `eslint`. |
| Remediation | Restore the directive directly above the offending `setKey` line (not above `useEffect`, which ESlint does not associate), with a comment stating why the effect is legitimate. |
| Regression test | `tests/unit/idempotency-key-render.test.mjs` still enforces the behaviour contract (eager init + guarded rotation); re-verified it fails when the guard is removed. |
| Verification | `npx eslint .` → **exit 0**, zero problems (checked the real exit code, not `tail`). |
| Commit | see §C entry for this session |
| Status | **VERIFIED** |

All future gates in this ledger are recorded with the **command's own exit code**, never a pipeline tail.

---

## C. Session-by-session activity log

### Session 1 — 2026-12-04 14:51 UTC (continuation)

**Reconcile.** Remote verified. `origin/master` advanced `8e520fc → cf6fa5e` (PR #33, my own Cycle R1).
`git diff --stat HEAD origin/master` is **empty** — the branch tree equals master, so no work is missing
and no integration was required. No uncommitted changes, no foreign work in the tree. 90 migrations,
`SECTION-2-CYCLE-R1.md` preserved, S2-001…S2-008 fixes all present.

**Investigated / discovered.** Ran the full gate matrix that the previous session had never executed:
`test:auth`, `test:storage`, `runtime:preflight`, `auth:preflight`, `verify:neon-runtime`, `check:rls`,
`audit:rls`. Discovered **S2-009**: `lint` was failing on master.

**Environment findings (not defects).**
- `runtime:preflight` fails when handed the **owner** connection (it inspects `session_user`), and passes
  with `{"ok":true,"findings":[{"code":"ok"}]}` when pointed at `RUNTIME_DATABASE_URL`. The runtime login
  `shuledesk_app_test` was independently verified: LOGIN, NOINHERIT, no superuser/BYPASSRLS, and four
  `SET`-only, `inherit=false` role memberships. The earlier "findings" were a wrong-target invocation.
- `verify:neon-runtime` → `status:"unverified"`, `not_a_hosted_neon_endpoint` — the verifier correctly
  refuses to accept a local server as Neon evidence. Classified `BLOCKED_ENVIRONMENT`.
- `auth:preflight` → partial: endpoint/database match and schema/role checks pass; provider
  project/branch cannot be independently confirmed without `DATABASE_TARGET_FINGERPRINT`.

**Commands executed (real exit codes).**
`typecheck` 0 · `eslint .` 0 (after S2-009) · `npm test` 245/245 · `test:db` 346/346 ·
`test:auth` 13/13 · `test:storage` 9/9 · `test:migrations` 0 (39+51) · `test:migrations:populated` 0
(2/13/8) · `check:rls` 0 · `audit:rls` 0 · `build` 0 · `runtime:preflight` (runtime login) 0 ·
`verify:neon-runtime` unverified-by-design · `auth:preflight` partial.

**Rechecked protected features.** All eight S2-00x corrections confirmed present in the tree and covered
by passing tests; Section 1 regression tests (`section1-*`, RLS, worker lockdown) are part of the
346 passing DB tests.

**Outstanding.** Continue A–G with issues beyond S2-008 (see §D); Neon/Vercel/provider acceptance is
owner-only.

---

## D. Outstanding work

| Item | Classification |
|---|---|
| Continue A–G audit beyond S2-001…S2-009 | `OPEN` — next cycles |
| `verify:neon-runtime` | `BLOCKED_ENVIRONMENT` — needs a non-production hosted Neon test branch + `RUNTIME_DATABASE_URL`; the verifier is correct to refuse local evidence |
| `auth:preflight` provider/branch identity | `OWNER_ACTION_REQUIRED` — set `DATABASE_TARGET_FINGERPRINT` |
| AzamPay callback/status acceptance, sandbox settlement | `OWNER_ACTION_REQUIRED` — real provider, Production acceptance stays `NOT VERIFIED` |
| Vercel deployment-pipeline verification | `OWNER_ACTION_REQUIRED` / deferred by instruction |
| Outbound refunds | Operationally recorded with provider evidence; no automatic refund API exists. `NOT_A_DEFECT_WITH_EVIDENCE` |
| Legacy plaintext gateway secrets | `OWNER_ACTION_REQUIRED` — rotation (`npm run secrets:reencrypt`) is deferred by instruction |
