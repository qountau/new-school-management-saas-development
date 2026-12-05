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
| Relationship to master | `git diff --stat HEAD origin/master` was **empty** at session start and `tree(f502147) == tree(origin/master)` at session end, i.e. master's content is still fully contained in this branch; the 10 master commits are merges. See the measured table further down for the check that confirms it. |
| Node / npm | `v22.22.3` / `10.9.8` (`package.json` engines: `22.x`) |
| Database | Disposable local **PostgreSQL 16.16** on `127.0.0.1:55432`, owner `postgres`, app role `authenticated`, runtime login `shuledesk_app_test` (LOGIN, NOINHERIT, `SET`-only memberships, no superuser/BYPASSRLS) |
| Migrations | **90** at Cycle-2 start → **94** after S2-010…S2-013 (merged in PR #34) → **95** after S2-014 (`20261203000051_inactive_subscription_capacity.sql`) |
| Test baseline | PR #34 merged. Baseline before Session 3: `test:db` 358/358, unit 245/245, `test:auth` 13/13, `test:storage` 9/9, all other gates exit 0, lint green. Session 3 end: **`test:db` 365/365**, everything else still exit 0. |
| Completed cycles | Section 1 R4–R12 (PR #32). Section 2 R1 (S2-001…S2-008, PR #33). Session 2: S2-009…S2-013 (PR #34, merged). Session 3: **S2-014**. All VERIFIED except S2-003 (`NOT_A_DEFECT_WITH_EVIDENCE`). |
| Session 4 start | HEAD `e51e2df`, `origin/master` `38cedfe` (PR #35 merged, carrying S2-014/S2-015); `git diff --stat HEAD origin/master` **empty**, nothing to integrate. 96 migrations, gates green (`test:db` 366/366). |
| Session 4 end | Session 4 commits. **101 migrations**; `test:db` **381/381**; unit 245/245. New: S2-018 and S2-019 **VERIFIED**; S2-016/S2-017 `NOT_A_DEFECT_WITH_EVIDENCE`. |
| Session 5 start | HEAD `985154d`, `origin/master` `2e68c58` (PR #36 merged); `git diff --stat HEAD origin/master` **empty**, nothing to integrate. 101 migrations, all gates green (`test:db` 381/381). |
| Session 5 end | HEAD `b4b0732`. **102 migrations**; `test:db` **388/388**; unit 248; new gate `test:concurrency` 3/3. S2-023…S2-026 **VERIFIED**. PR #37 opened. |
| **Session 6 start** | **2026-12-05 06:18 UTC.** HEAD `b4b0732`; `origin/master` **`e78b6c6`** (PR #37 **merged**). `git merge-base --is-ancestor HEAD origin/master` → true and `git diff --stat HEAD origin/master` **empty**: Session 5's work is fully in master and nothing needed integrating. 102 migrations applied, PG 16.16 :55432, `Etc/UTC`, Node v22.22.3 / npm 10.9.8. |
| Session 6 baseline result | `typecheck`, `lint`, `test` 248, `test:auth` 13, `test:storage` 9, `test:concurrency` 3 all **PASS**; **`test:db` FAILED 387/388** — the S2-026 test from Session 5, with **no code change** since it passed. Root cause found and fixed as **S2-028**; `test:db` back to **388/388**. |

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

### S2-010 — the settlement core could resurrect a refunded order
| Field | Detail |
|---|---|
| Severity | **Medium** (latent today; direct child of the verified settlement path) |
| Original problem | `sync_gateway_order()` short-circuits only on `paid`. Called with `'paid'` against a **refunded** order it flipped the order back to `paid`. Measured: order `refunded` → after the call `{status:'paid'}`, payment still `reversed`, and the parent's `/pay/<token>` page said **"paid"**. |
| Affected files | `db/migrations/20261203000047_refunded_order_settlement_guard.sql` (new), `tests/db/section2-money-integrity.test.mjs` |
| Root cause | S2-007 added the `refunded` state and guarded `settle_verified_gateway_order()`, but not its allocation **core** `sync_gateway_order()`. Every other order transition (`cancel_gateway_order`, `gateway_order_attach_checkout`, `record_gateway_checkout_rejection`, `record_gateway_verification_result`) is already scoped to `('pending','processing')` — I checked all of them; only this one lacked a guard. |
| Remediation | New forward migration (000046 may already be applied elsewhere) recreating `sync_gateway_order` with a `refunded` branch placed before the `paid` replay branch. It **returns** `{status:'rejected', reason:'payment_refunded', terminal:true}` and writes a `rejected_after_refund` event (returning, not raising, so the evidence row commits). |
| Regression test | `tests/db/section2-money-integrity.test.mjs` → "S2-010 …" (3 tests: refusal, positive control, provenance forge) |
| Verification | Fresh DB `s2_fresh` → 91 migrations applied; upgrade path on the existing DB → applied. `test:db` **349/349**; `test:migrations` and `:populated` pass. Probe `​.cache/s2-sync-refund.mjs`: order stays `refunded`, page stays `refunded`. Grant check asserts `authenticated`/`anon` still hold no EXECUTE. |
| Commit | see §C session entry 2 |
| Status | **VERIFIED** |

**Reachability note (recorded honestly).** `sync_gateway_order` is **not** executable by `authenticated` or
`anon` (verified with `has_function_privilege`), and no definer except
`settle_verified_gateway_order` calls it. So the resurrect behaviour was **not exploitable by an
application user** at the time it was found — it was a latent hole immediately under the settlement
path and would have gone live the moment that grant was restored. The regression test drives the core
on the owner connection with an identity claim (the same effective context as the internal call) and
separately asserts the grant stays revoked.

Also confirmed while here: the `payments_gateway_provenance_only` trigger rejects a `gwo:` payment
unless a **consumed** settlement token exists for that exact order/amount/currency, so the core cannot
be used to forge a gateway payment. This is now pinned by its own test.

### S2-011 — two renewal runs billed the same school twice for one period
| Field | Detail |
|---|---|
| Severity | **Medium** (live: the renewal worker is money-moving and is meant to be safe to retry) |
| Original problem | `run_subscription_renewals()` deduplicates with `not exists (select 1 … status in ('issued','paid') and period_start >= renews_on)`. Under READ COMMITTED two overlapping runs both evaluate it before either commits. Measured with two real connections: both returned `{renewals_created:1, failed:0}` and the school ended with **2 renewal invoices for period 2026-12-06**. |
| Affected files | `db/migrations/20261203000048_platform_renewal_period_uniqueness.sql` (new), `tests/db/section2-money-integrity.test.mjs` |
| Root cause | Read-then-insert dedup with no write-side constraint. `create_platform_invoice()` had no uniqueness of its own, and there was no index on `(school_id, plan_key, period_start)`. |
| Remediation | Two layers. (1) Partial unique index `platform_subscription_invoices_live_period` on `(school_id, plan_key, period_start)` where `plan_key is not null and status <> 'void'` — the database refuses the duplicate. (2) `create_platform_invoice()` takes `pg_advisory_xact_lock(hashtextextended('platform-invoice:…', 0))` per (school, plan, period) and returns the existing live invoice instead of minting a second one, so retries stay idempotent and the worker's `failed` counter stays honest. |
| Regression test | 4 tests: the index rejects a raw duplicate (`23505`), the worker is idempotent across repeated runs with `failed = 0`, a new period is still billable at the plan price, a **void** invoice does not block a correction, and a non-admin cannot mint. |
| Verification | Deterministic cross-session proof `.cache/s2-011-deterministic.mjs`: A holds an uncommitted invoice, B asks for the same period — **pre-fix** B minted its own in 4 ms → 2 live invoices; **post-fix** B blocks on the lock (57014 at a 1.5 s timeout) → 1 live invoice. Fresh DB reached **92 migrations**; `test:db` **353/353**. |
| Commit | see §C session entry 3 |
| Status | **VERIFIED** |

**Note on historical duplicates.** The index is created without cleaning up existing rows. If a production
database already holds duplicate renewal invoices, this migration fails loudly rather than silently
deleting money rows — the operator must void the surplus invoice deliberately. That is the intended
behaviour and is stated in the migration header.

**Honest note on flakiness.** My first two-connection reproduction matched only ~50% of the time (the
window is small), so it is **not** used as proof; the deterministic uncommitted-row probe above is. Worth
recording because "raced once" is not evidence.

### S2-012 — the public payment page and gateway verification could not run in production
| Field | Detail |
|---|---|
| Severity | **High** (the parent-facing payment surface was entirely dead; every gateway verification stopped before settlement) |
| Original problem | The app connects as the **runtime login** (`NOINHERIT`, member of `authenticated`). Three functions it calls were reachable only by the owner. Measured **as the runtime login**, no role drop: `public_gateway_order` → `42501`, `gateway_order_config` → `42501`, `log_gateway_event` → `42501`. `/pay/<token>` therefore threw instead of rendering (a parent following the SMS link got a 500, not even a 404), `/api/payments/status/<token>` returned nothing, and `verifyAndSettleOrder()` aborted at the config read. |
| Affected files | `db/migrations/20261203000049_public_payment_page_reachability.sql` (new), `src/lib/payments/webhook.ts`, `src/dal/payments.ts`, `tests/db/public-payment-reachability.test.mjs` (new) |
| Root cause | Two independent mistakes compounding. (a) **Reachability:** `20260101000015` revokes these from PUBLIC and nothing ever grants them back; the call sites run *unqualified* on the pool, so they execute as the login, which is NOINHERIT and gains nothing from a grant to `authenticated`. Owner-scoped tests and `withUser()` paths never exercised that context. (b) **Not fixable by granting:** `gateway_order_config()` returns the school's raw `api_key`/`api_secret`/`webhook_secret`, so granting it to an application role would hand provider credentials to any signed-in user who can guess an order id. Same shape for `log_gateway_event()`, which has no school check of its own. |
| Remediation | Split by consumer instead of widening. `public_gateway_order` (masked payload, token is the capability) → `authenticated` + the runtime login by name. `gateway_order_config` (secrets) → `settlement_service` + the runtime login only; the webhook now reads it through `withWorkerRole("settlement_service", …)`. `log_gateway_event` → `settlement_service` only; `log()` now writes inside the worker role rather than inheriting the caller's. The login is discovered by name in SQL (no CI or hosted login name hard-coded). |
| Regression test | `tests/db/public-payment-reachability.test.mjs` (4 tests) runs on the **real runtime login**: page readable, payload exposes no `api_key`/`api_secret`/`webhook_secret`, config readable by login + worker but `42501` for `authenticated`/`anon`, audit log not an application capability. |
| Verification | Against the pre-fix ACL the new suite is **0/4**; after the migration **4/4**. Fresh DB → **93 migrations**; upgrade path applied cleanly. `test:db` **357/357**, `test:auth` 13/13, `test:storage` 9/9, unit 245/245, `typecheck`/`lint`/`build`/`test:migrations(+populated)`/`check:rls`/`audit:rls` all exit 0. |
| Commit | see §C session entry 4 |
| Status | **VERIFIED** |

**Section-1 boundary respected (a correction I made to my own fix).** My first version also granted
`public_gateway_order` to `anon`. `tests/db/section1-cycle-r10-structural.test.mjs` failed: R10-01
deliberately forbids **any** SECURITY DEFINER being executable by `anon`, because it would run with the
owner's RLS bypass and no identity at all. That is the correct invariant, so I removed the `anon` grant and
the page is served by the trusted runtime login instead. I did not touch the Section-1 test.

Also **rejected** as part of this fix, deliberately:
* granting `log_gateway_event` to `authenticated` — it has no school check, so any signed-in user could
  forge audit rows for any school. The webhook uses the worker role instead.
* `set local role anon` in `publicOrder()` — the runtime login is not a member of `anon`, so that fails
  with `42501` too (measured). The by-name grant is the correct mechanism.
* a blanket `grant … to authenticated` to "make it work" — it would have re-opened the credential leak.

**Runtime confirmation (not just unit evidence).** I ran the built app (`next start`) on the runtime login
and fetched the real routes with a created order token:

| route | before the grant | after the migration |
|---|---|---|
| `/pay/<token>` | **HTTP 500** | **HTTP 200** (12 KB page, renders `TZS 1,500`) |
| `/api/payments/status/<token>` | **HTTP 500** | **HTTP 200** `{"status":"pending","payment_url":null}` |
| `/pay/<unknown-token>` | — | **HTTP 404** (not a 500) |

The server log for the failing case is `42501 permission denied for function public_gateway_order` inside
`src/dal/payments.ts` — the exact defect, from the app, not from a probe. Grant restored afterwards; the
probe order was deleted.

**Scope note (recorded, not fixed).** The same reachability gap exists for six *cron/worker* functions
called unqualified on the pool (`run_auto_invoicing_tracked`, `run_reminder_generation`,
`cleanup_settlement_tokens`, `platform_overview`, `platform_settlement_actor`,
`platform_automation_actor`). They are unreachable by the runtime login for the same NOINHERIT reason and
should run through `withWorkerRole()` like the worker contracts already do. That is a separate change to
worker entrypoints (not money-settlement logic), so it is logged as the next cycle's work rather than
bundled into this fix.

### S2-014 — a cancelled school silently regained full trial capacity
| Field | Detail |
|---|---|
| Severity | **Medium** (entitlement bypass; no payment is lost, but a non-paying school gains more capacity than the plan it stopped paying for) |
| Original problem | `_plan_internal()` resolved capacity as `coalesce((select plan_key … status='active'), 'trial')`. The `'trial'` fallback was intended for a brand-new school with no subscription row, but it also fired for a school whose row **exists** and is `cancelled`/`expired`/`past_due`. Measured: subscription `active` on a 20-student plan → `_plan_internal()` = `qcaaabaaa, max_students=20`; after `status='cancelled'` → **`trial, max_students=150`**. A school that stopped paying for 20 students could admit 150 (7.5×), and the SMS allowance grew the same way. |
| Affected files | `db/migrations/20261203000051_inactive_subscription_capacity.sql` (new), `tests/db/section2-subscription-entitlements.test.mjs` (new) |
| Root cause | One lookup served two different questions — "does this school have a plan yet?" and "what is this school entitled to?". Migration 77 (`20261203000033`) hardened the *no plan resolved* case but left the `'trial'` coalesce in place, so an inactive row still resolved to a plan. Every enforcement path (`assert_student_limit`, `assert_staff_limit`, `assert_sms_limit`, `_adjust_capacity`, `_adjust_sms_reservation`) and the read path (`my_plan`) inherit it. |
| Remediation | The trial fallback now applies **only when the school has no subscription row at all** (genuine onboarding). A row that exists but is not active resolves to **no plan**, which every caller already handles as `54000 Plan capacity limit reached` — the same refusal migration 77 introduced. Fail closed rather than "keep the paid plan": a school that stopped paying may add nothing new, while reads and all existing rows are untouched, and reactivation restores capacity immediately because the lookup is evaluated per call. |
| Regression test | `tests/db/section2-subscription-entitlements.test.mjs` (7 tests): active plan used verbatim; `cancelled`/`expired`/`past_due` each resolve to no plan **and** the fixture asserts trial really is the larger allowance so the test means something; a school with **no row** still gets trial (onboarding preserved); reactivation is instant; and a behavioural test proves the guard refuses the insert with `54000` leaving no partial row. |
| Verification | Fresh DB → **95 migrations**; upgrade path applied cleanly. New suite **7/7**. Load-bearing check: restoring the pre-fix `_plan_internal` body in a scratch DB → **5 of 7 fail**. Full sweep after the change: `test:db` **365/365**, `test:auth` 13/13, `test:storage` 9/9, `typecheck`/`lint` exit 0. |
| Commit | see §C session entry 6 |
| Status | **VERIFIED** |

**Protected behaviour re-checked before changing this.** `my_plan` is called by `src/dal/subscription.ts` and
asserted in two Section-1 suites (`section1-acceptance`, `section1-tenant-boundaries`) — but those assert
only **cross-tenant denial**, not capacity values, so the change cannot break them (confirmed by the 365/365
sweep). The onboarding case is explicitly preserved and now pinned by its own test, because that is the
behaviour the `'trial'` fallback exists for.

**Also audited this cycle and found sound (no defect):**
* `late-fees` cron: `asPlatformAdmin` + `run_late_fees_all`, which carries its own `is_platform_admin()`
  guard and is executable by `authenticated` — so unlike S2-013 the route's role sequence works. Verified
  rather than assumed.
* `r2-cleanup` cron: uses a bare `pool.connect` but wraps every statement in `maintenanceRows()` with
  `set local role maintenance_service`; all nine functions it calls are `maintenance_service`-only and
  correctly unreachable by the login.
* `_adjust_capacity` / `_adjust_sms_reservation` enforcement itself is correct — the conditional `where`
  on the upsert plus `54000` on a null return genuinely blocks over-capacity; the defect was only which
  plan the limit came from.

### S2-015 — a gateway charge that only partly fit an invoice vanished completely
| Field | Detail |
|---|---|
| Severity | **High** (a real payment left no record anywhere; unrecoverable from the system's point of view) |
| Original problem | `settle_verified_gateway_order()` had three branches for "charge larger than the remaining balance". The middle one recorded the excess for review, then delegated the **full** amount. `sync_gateway_order → record_payment` refuses with `22023 'Payment exceeds the outstanding balance by %'`, and that raise rolled back the transaction — **including the `unmatched_payments` row written moments earlier**. Measured (invoice 100000; 60000 already paid in cash, balance 40000; parent then pays 100000 via AzamPay): `settle RAISED: Payment exceeds the outstanding balance by 60000.00`, `credited=0`, `held_for_review=0`, `order=pending`. The one-time settlement token was already consumed, so a retry could not settle it either. |
| Affected files | `db/migrations/20261203000052_partial_settlement_allocation.sql` (new), `tests/db/section2-money-integrity.test.mjs`, `tests/db/online-payments.test.mjs` |
| Root cause | The function computed the absorbable remainder and wrote the difference to the review queue, but then passed the **unreduced** amount downstream. `record_payment`'s over-allocation guard is correct and must stay; the caller simply gave it an amount it could never allocate. |
| Remediation | `record_payment` gains `p_allocate_cap numeric default null` — it credits `least(p_amount, cap)` while the payment row still records the **full** amount received, and the `22023` guard is unchanged for every other caller. `sync_gateway_order` forwards the cap (still verifying `p_amount` against the **order**, so the provenance trigger stays satisfied). `settle_verified_gateway_order` passes the absorbable amount, holds the remainder for review, and now locks the invoice rows `for update` so a concurrent settlement cannot read the same balance. Old arities are dropped at the end of the migration, and their **ACLs are restored** (see the note below). |
| Regression test | `S2-015` in `section2-money-integrity.test.mjs`: settle must not raise, order becomes `paid`, `credited + held == 100000`, invoice settled by 60 000 cash + 40 000 gateway, balance exactly `0.00`. Written to assert the invariant, not an implementation detail. |
| Verification | Fresh DB **96 migrations**; both DBs migrated. New suite passes; reverting only the caller to the pre-fix call in a scratch DB → **test fails** (`held_for_review=0`, `order=pending`), so it is load-bearing. `test:db` **366/366**. |
| Commit | see §C session entry 7 |
| Status | **VERIFIED** |

**A serious side-effect I caused and caught — record it.** Adding a `DEFAULT`ed parameter does not replace a
function, it creates a new one, so the migration had to `DROP` the old `record_payment` and
`sync_gateway_order` arities. **`DROP` + `CREATE` resets the ACL to PostgreSQL's built-in default, which
grants `EXECUTE` to `PUBLIC`** — silently making both money functions executable by **`anon`**. The
Section-1 R10-01 structural test (`no SECURITY DEFINER is executable by anon`) caught it: 12 tests went red.
I recovered the exact prior ACLs from a scratch database
(`record_payment`: `postgres`, `authenticated`; `sync_gateway_order`: `postgres` only), re-applied them
explicitly in the migration, and verified the ACLs byte-for-byte afterwards. Without that test this would
have shipped as a **privilege escalation on the two most security-sensitive functions in the system**.
Lesson added to §Errors: *never assume `create or replace` when adding a parameter — and always re-apply
grants after a drop.*

**Design note.** The three-figure split is now auditable: `payments.amount` = what the parent paid,
`payment_allocations` = what reached invoices, `unmatched_payments` = what awaits review, and the
`gateway_events` row records both allocated and held amounts. `payments` is deliberately NOT reduced,
because the parent really did pay 100 000 — reducing it would understate receipts.

### Relationship to `origin/master` (measured, corrected)
An earlier version of this section claimed the branch and master were **mutually exclusive trees** and that
merging would delete other work. **That was wrong**, and it came from reading a two-dot
`git diff HEAD origin/master` as though it meant "master has work this branch lacks".

The measured facts:

| Check | Result |
|---|---|
| `git merge-base HEAD origin/master` | `f502147` |
| `tree(f502147)` vs `tree(origin/master)` (`cf6fa5e`) | **identical (YES)** |
| `git diff --stat origin/master...HEAD` | 12 files, **1157 insertions, 11 deletions** — the 11 deletions are lines replaced inside `webhook.ts`, `platform-admin.ts`, `payments.ts`, the renewals route and `Form.tsx`; **no file is removed** |
| files present in master and missing here | **none** |
| `git merge-tree --write-tree HEAD origin/master` | clean, no conflicts |
| commits in master not in HEAD | 10, all merge commits carrying a tree already present here |

So master's content **is** an ancestor of this branch: the 10 commits are merge commits whose tree equals
`f502147`. A merge is an ordinary fast-forward-equivalent, adds only this branch's new work, and deletes
nothing. `git merge-base --is-ancestor` returns false only because the *commits* differ, not the content.

Lesson for the next session (worth keeping): **`git diff A B` is two-dot and symmetric; use
`git diff A...B` for "what does this branch add", and compare trees before ever claiming divergence.**

### S2-013 — the platform renewal sweep could never run from its cron route
| Field | Detail |
|---|---|
| Severity | **Medium** (live: no school was ever renewed automatically) |
| Original problem | `/api/cron/platform-renewals` resolves the automation actor under `maintenance_service`, switches to the application role, then calls `mark_lapsed_subscriptions_past_due()` and `run_subscription_renewals()`. Measured on the runtime login: `mark_lapsed…` reachable, `run_subscription_renewals()` → **42501** in every role the route can assume (`maintenance_service`, `authenticated`, login). The sweep raised on every scheduled run and the route's `try/catch` turned it into a generic 500, so nothing looked broken from the outside. |
| Affected files | `db/migrations/20261203000050_renewal_sweep_worker_grant.sql` (new), `src/lib/cron/platform-admin.ts`, `src/app/api/cron/platform-renewals/route.ts`, `tests/db/public-payment-reachability.test.mjs` |
| Root cause | Same shape as S2-012, one layer over: a **worker contract** invoked from the application role. The worker roles are NOLOGIN and not members of `authenticated`, so switching to the app role does not make a worker function callable. |
| Remediation | Grant EXECUTE to `maintenance_service` (keeping the existing `authenticated` grant for the platform-admin UI path) **and** teach `asPlatformAdmin()` an `asWorker(role, fn)` helper that switches to an allowlisted worker role on the same connection — identity claim intact — then restores the application role. The route now calls the sweep through it. |
| Regression test | New test in `tests/db/public-payment-reachability.test.mjs` replays the route's exact sequence on the **real runtime login**: actor resolves, sweep executes with `failed = 0`, dunning sweep runs, and a caller without a platform-admin identity is still refused. Verified it bites: revoking the grant → that test fails (4/5); restoring it → 5/5. |
| Verification | Fresh DB → **94 migrations**; upgrade path applied cleanly. `test:db` **358/358**, unit 245/245, `test:auth` 13/13, `test:storage` 9/9, `test:migrations(+populated)`/`check:rls`/`audit:rls`/`typecheck`/`lint`/`build` all exit 0. |
| Commit | see §C session entry 5 |
| Status | **VERIFIED** |

**A wrong assumption I corrected mid-fix.** My first version of the regression test asserted that
`authenticated` must get `42501` on the sweep. It came back `OK` — because `authenticated` *does* hold the
grant by design, for the platform-admin UI path where the admin's own identity satisfies the guard. The
grant is not the protection; `is_platform_admin()` is. The test now asserts that a caller without a
platform-admin identity is refused, which is the real contract. Deleting the `authenticated` grant would
have broken the working UI path.

All future gates in this ledger are recorded with the **command's own exit code**, never a pipeline tail.

### S2-016 — installment rounding (derivative check of S2-015) — NOT_A_DEFECT_WITH_EVIDENCE
| Field | Detail |
|---|---|
| Severity | n/a (suspected Medium: a rounding scheme can lose or invent cents, or emit a zero installment) |
| Question | Does splitting an invoice total into N installments preserve the total exactly, via `round(total/numerator, 2)` and remainder-to-last, or can it drift? |
| Method | `.cache/s2-016-installment.mjs` — 15 deliberately awkward cases: `0.03/3`, `1/3`, `7/7`, `123456.78/13`, `1000000.01/24`, plus 1-cent and 24-way splits. Compared `sum(installments)` to the total exactly, and checked every installment is `> 0`. |
| Evidence | **0 mismatches** across all 15 cases; **no** zero or negative installment; the `installments_sum_check` trigger is present and enforced. |
| Conclusion | Correct as designed. No change made. |
| Status | **NOT_A_DEFECT_WITH_EVIDENCE** |

### S2-017 — cross-order settlement race (derivative check of S2-015) — NOT_A_DEFECT_WITH_EVIDENCE
| Field | Detail |
|---|---|
| Severity | n/a (suspected High: two *different* orders settling the same invoice concurrently could both read the same balance) |
| Question | Before S2-015 only a **per-order** advisory lock existed, so two different orders on one invoice were not mutually excluded. Does `settle_verified_gateway_order` now serialise on the invoice itself? |
| Method | (a) structural: inspect the function body; (b) data: count invoices with more than one open order; (c) **deterministic two-session probe** `.cache/s2-017-deterministic.mjs` — session A holds the invoice row inside its settlement transaction, session B attempts to settle a second order on the same invoice. |
| Evidence | (a) the body contains `for update` on the invoice rows (added by S2-015) **in addition to** the per-order advisory lock; (b) **0** invoices hold more than one open order (`gateway_orders_one_active_per_invoice`); (c) session B **blocks** → `{"blocked":true,"code":"57014","ms":1201}`. |
| Conclusion | Correct — and now a **protected contract**, because the invoice-level lock is the only thing preventing the race if the one-active-order index is ever relaxed. No change made. |
| Status | **NOT_A_DEFECT_WITH_EVIDENCE** |

### S2-018 — fee reminders could never be queued, and one contention aborted the whole job
| Field | Detail |
|---|---|
| Severity | **High** (no reminder SMS was ever queued for any school; plus total job loss on contention) |
| Original problem | Three defects in `run_reminder_generation()`, all on the live cron path. (1) **No reminder could ever queue.** The cron route calls the function under `maintenance_service` with no request identity, so `auth.uid()` is NULL. `message_outbox.created_by` is `not null default auth.uid()` with an FK to `auth.users`, so every enqueue raised **23502** and the route returned a generic 500. Measured on the real path: `{"ok":false,"code":"23502","msg":"null value in column \"created_by\" of relation \"message_outbox\" violates not-null constraint"}`. (2) **Concurrent runs aborted the whole job.** Dedup was `if exists (select 1 from reminder_log … dedup_key) then … continue`, followed by a plain `INSERT`. `reminder_log` has `UNIQUE (school_id, dedup_key)`, so two overlapping runs (cron + retry, or overlapping schedules) both passed the existence check and the loser raised **23505** — aborting the entire function call and dropping every remaining stage for every remaining school. Same failure class as S2-011. (3) **The summary under-reported schools.** `if v_stage.school_id <> v_last_school` is NULL when `v_last_school` is NULL, so the first school was never counted. |
| Affected files | `db/migrations/20261203000053_reminder_generation_actor_and_dedup.sql` (new), `tests/db/section2-reminder-generation.test.mjs` (new) |
| Root cause | A background job written as though it ran with a human identity, plus a read-then-write dedup that is not atomic. The `created_by` default silently encoded "there is always an `auth.uid()`", which is false for every scheduled job. |
| Remediation | Resolve `v_actor := public.platform_automation_actor()` once (the documented automation identity, and the same account the other worker jobs act as) and pass it explicitly as `created_by`. Replace the check-then-insert with `on conflict (school_id, dedup_key) do nothing returning gen_random_uuid() into v_claim_token`; when the token is NULL another run owns the row, so increment `skipped` and `continue`. **The claim is taken *before* the outbox enqueue**, so the losing run cannot double-send. Use `is distinct from` for the school counter. `CREATE OR REPLACE` preserves the ACL — verified `{postgres=X/postgres,maintenance_service=X/postgres}` before and after, so no grant repair and no escalation. |
| Regression test | `tests/db/section2-reminder-generation.test.mjs`, 5 tests, builds a real invoice + guardian fixture and executes the function **as `maintenance_service` with no identity**, exactly as the route does. Covers the enqueue, `created_by` attribution, the school counter, repeat-run dedup, a pre-existing `reminder_log` row that must not abort the call, and the ACL. **Verified it bites:** restoring the pre-fix body → **2/5 pass, 3 fail**; re-applying the fix → 5/5. The pre-existing `runtime-role-contract` assertion only checked that the return was an object on an *empty* database, so it stayed green throughout while the feature was dead. |
| Verification | Fresh DB via `test:migrations` (canonical contract + idempotent re-run) **and** upgrade path both exit 0. On the dev DB the live cron path went from `23502` to `{"ok":true,"queued":6,"schools":6}`. `test:db` **371/371** (366 + 5 new). |
| Commit | see §C session entry 6 |
| Status | **VERIFIED** |

**Design note.** Reminder rows are not financial — `reminder_log` and `message_outbox` are an SMS queue with
its own `UNIQUE (school_id, dedup_key)` contract — so the *contention* defect is High, not Critical. The
*functional* defect (1) is the more serious one in practice: it was completely silent. The route's
`catch` logged a worker failure and returned 500, and nothing in the product surface distinguished "no
reminders are due" from "reminders have never worked". The lesson is the same one S2-013 taught, one layer
closer to the schema: **`not null default auth.uid()` is a design-time assertion that an identity exists,
and no scheduled job satisfies it.**

**A defect I fixed inside my own fix, worth recording.** My first version of the concurrency fix claimed the
row with `returning id into v_reminder_id` where `v_reminder_id` was declared `uuid`. `reminder_log.id` is
`bigint` (identity sequence), so the assignment raised **22P02 `invalid input syntax for type uuid: "2"`** —
I had introduced a new failure while fixing an old one, and it only appeared because the probe executed the
real path. `returning gen_random_uuid()` supplies a sentinel of a type that cannot clash with the table's
own key. **A claim variable's type must never be borrowed from a column it does not store.**

**Fixture hygiene.** Probing against the shared dev DB left fixture schools behind, and `schools` cannot be
deleted once `audit_logs` references it (`audit_logs` is append-only by design — correct, protected
behaviour, not a defect). I neutralised the strays (`status = 'suspended'`, `reminder_stages.is_active =
false`) rather than weakening the audit guard, and every test since runs inside `begin`/`rollback`. The dev
DB now reports **0 active school+stage pairs**.

---

### S2-019 — every automatically generated invoice had no author
| Field | Detail |
|---|---|
| Severity | **Medium** (auditability: "who billed this family?" unanswerable for all automated billing) |
| Original problem | `_invoice_engine()` is reached from **two** callers: the human path (`generate_invoices` / `generate_term_invoices`, where `auth.uid()` is the acting user) and the cron path (`run_auto_invoicing` → `generate_term_invoices_core` → `generate_invoices_core`, invoked by `/api/cron/invoices` under `maintenance_service` with **no** identity). `invoices.created_by` is **nullable** and defaults to `auth.uid()`; the insert did not name the column. The human path therefore worked, but the cron path silently wrote **NULL**. Measured on a real fixture: the cron created `INV-2026-000001` with `created_by IS NULL`, while the *same* school billed through `generate_invoices` as an authenticated owner recorded that owner. Nothing raised — the invoice simply had no author. |
| Affected files | `db/migrations/20261203000054_invoice_engine_actor_attribution.sql` (new), `tests/db/section2-invoice-attribution.test.mjs` (new) |
| Root cause | Same shape as S2-018, one layer down: a nullable `default auth.uid()` column is an implicit assertion that an identity exists, and the cron path does not satisfy it. Because the column is nullable the failure is **silent** (S2-018's sibling was loud only because `message_outbox.created_by` is NOT NULL). |
| Remediation | `v_actor := coalesce(auth.uid(), public.platform_automation_actor())`, resolved once, and pass it explicitly on the invoice insert. The human path is untouched (it keeps the real user) — that is the protected behaviour, asserted first in the test. |
| Regression test | `tests/db/section2-invoice-attribution.test.mjs` — 4 tests: human path records the acting user; **cron path records the automation actor, not NULL**; no invoice is left without an author; and `auth.uid()` still takes precedence when present. **Verified it bites:** restoring the pre-fix body → **2/4 pass, 2 fail**; with the fix, 4/4. |
| Verification | `test:migrations` fresh + upgrade (39 base + 59 upgrade, canonical contract, idempotent re-run) exit 0. Applied on the dev DB → **98** migrations. Live cron probe: `created_by` went from `null` to `00000000-0000-4000-8000-000000000102`. `test:db` **375/375** (371 + 4 new). |
| Commit | see §C session entry 6 |
| Status | **VERIFIED** |

**Two fixture lessons (recorded so they are not relearned).** (1) The cron path's fixture must be inserted **on the same connection** as the job invocation: the fixture lives in an uncommitted transaction, and a second connection at READ COMMITTED cannot see it, so the job reports `{"invoices":0}` and looks like it "has nothing to do". (2) `generate_invoices_core` is **not** granted to `maintenance_service` — testing the cron path means calling `run_auto_invoicing_tracked()` (the real entry point), not the inner engine. Both mistakes initially looked like "the defect does not reproduce".

**Migration-integrity note.** `20261203000053` had been applied and then edited while I was still iterating; the runner correctly refused with `Migration integrity failure: … checksum changed after application` rather than silently re-running it. I verified the **live function body was byte-identical to the file** and corrected only the stale checksum row, then let the runner proceed — I did not disable the check. Committed code from now on is immutable once applied.

### S2-020 — reminder suppression was invisible; the counter could never be non-zero
| Field | Detail |
|---|---|
| Severity | **Low-Medium** (operational observability, not financial; no SMS was mis-sent) |
| Original problem | `run_reminder_generation()` returns a `suppressed` counter that **nothing ever incremented** — it was structurally always 0. The check is real (it re-reads `invoice_balances` and skips when the invoice was settled or voided after the scan), but the skip was a bare `v_skipped_stages := v_skipped_stages + 1; continue;` with **no record**. An operator therefore could not distinguish "no reminder was due" from "a reminder was deliberately withheld because the family had just paid". The **original** migration (`20261130000003_phase3_reminders.sql`) did write a `reminder_log` row with `status = 'suppressed'` and a reason; a later rewrite dropped that branch. |
| Affected files | `db/migrations/20261203000055_reminder_suppression_visibility.sql` (new), `tests/db/section2-reminder-generation.test.mjs` |
| Root cause | A rewrite preserved the control flow but dropped the audit side-effect, leaving a summary field that cannot be non-zero and an event class with no durable record. |
| Remediation | Restore the `reminder_log` insert with `status = 'suppressed'` and a human-readable `suppress_reason`, `on conflict do nothing`, and increment `v_suppressed`. No SMS is queued (non-financial). Because `reminder_log` is `UNIQUE (school_id, dedup_key)`, the suppressed row uses `dedup_key \|\| ':suppressed'` — **sharing the key would let a suppression permanently block a later real reminder for the same invoice/stage/day**, and the two outcomes are distinct facts that both deserve a row. |
| Regression test | 1 new test (suite now **7**): a suppressed row and a queued row **coexist** for the same base key; a suppression queues no SMS; replaying the suppression is idempotent, not a 23505. |
| Verification | `test:migrations` fresh + upgrade (39 base + 60 upgrade) exit 0; applied → **99** migrations. `test:db` **377/377**. |
| Commit | see §C session entry 7 |
| Status | **VERIFIED (partial — see below)** |

**Honest limitation, stated rather than papered over.** The suppression branch is reachable **only when a
payment commits between two statements of the same function call** (the invoice scan has already taken its
snapshot when the balance re-check runs), so it cannot be forced from a test without adding a hook to
production code. I attempted a deterministic construction (activate the stage and pay inside the same
transaction, then `ROLLBACK TO SAVEPOINT` to obtain a fresh snapshot) and **it did not reproduce** — the
savestate trick cannot interleave into a running PL/pgSQL function, which only takes a new snapshot at
statement start. The branch itself is therefore **inspection-verified and its key semantics are
test-verified**, not execution-verified. I chose not to add test-only hooks to shipped code for this.

**Deliberately NOT fixed (recorded as an observation, not a defect).** `reminder_stages` models three things
the job has never used: `quiet_from`/`quiet_until` ("do not send between these times", per the migration
comment), the `channels` array (`sms` **and** `email`), and `template_sms_sw`. No code path reads any of them
(`grep` finds zero references outside the migration that created them), so this is an **unimplemented
feature**, not a regression — honoured data would need new email-delivery infrastructure, which is a Section 3
feature decision, not a minimal correction. Separately, `parents.single_active_guardian` deduplication does
not exist anywhere, and an SMS is queued per *guardian link*, so a student with two active guardian links
produces two SMS. Flagged, not changed.

**A process correction.** I first applied this change by **editing the already-committed migration
`20261203000053`**. That is exactly what the rules forbid, so I reverted the edit (`git checkout`) and moved
the change into a new forward migration `20261203000055`. The committed 053 was restored byte-identical to
its applied state.

### S2-021 — one school's SMS quota aborted fee reminders for every school
| Field | Detail |
|---|---|
| Severity | **High** (cross-tenant availability: a single tenant at quota stopped reminders for all others) |
| Original problem | `guard_sms_limit()` is a trigger on `message_outbox`; it raises **54000 'Monthly message limit reached'** when a school has consumed its plan's monthly allowance. `run_reminder_generation()` had **no handler**, so the first school at quota terminated the entire function call — **every remaining stage for every remaining school was lost**, behind a generic 500 from the cron route. Measured with two fixture schools (one at `max_sms_per_month`, one healthy): `{"ok":false,"code":"54000","msg":"Monthly message limit reached","where":"… _adjust_sms_reservation … guard_sms_limit … run_reminder_generation() line 114"}` and the healthy school received **nothing**. Same failure class as S2-018 (one tenant's condition destroying a whole multi-tenant job), but triggered by normal, expected quota exhaustion rather than a race. |
| Affected files | `db/migrations/20261203000056_reminder_sms_quota_isolation.sql` (new), `tests/db/section2-reminder-generation.test.mjs` |
| Root cause | A multi-tenant batch job written without per-tenant error containment. The quota is a **legitimate per-school condition**, so it must degrade that school only — not the run. |
| Remediation | Two layers. (1) New helper `_sms_quota_available(school)` lets the job check the allowance **before claiming** a reminder: a suppressed reminder is recorded (`status 'suppressed'`, `dedup_key ':<quota>'`, reason "Monthly message limit reached for this school") and no claim is taken, so it can still be sent later the same day once allowance appears. (2) The enqueue is wrapped in a `begin … exception when sqlstate '54000'` block so a concurrent run consuming the last unit cannot abort the rest of the sweep. Helper is `SECURITY DEFINER`, restricted to `maintenance_service` (`anon` and `authenticated` both refused — asserted). |
| Regression test | 2 new tests (suite now **9**): a capped school plus an independent healthy school in one run yields `{queued, suppressed ≥ 1}` with **the healthy school still served** (the regression), the capped school queues nothing and records its suppression, and the helper's ACLs are worker-only. **Verified it bites:** reverting to the pre-fix function and dropping the helper → 4 tests red (the quota test, the helper test, and two downstream that cannot run because the aborted transaction poisons the suite). |
| Verification | `test:migrations` fresh + upgrade (39 base + 61 upgrade) exit 0; applied → **100** migrations. Live probe: `{"ok":true,"queued":1,"suppressed":1,"schools":2}`, healthy school served. `test:db` **379/379**. |
| Commit | see §C session entry 8 |
| Status | **VERIFIED** |

**Why this was worth finding.** It needed no attacker and no race: a school that had a busy SMS month (statements, announcements, receipts) would hit its allowance, and from that moment **no school on the platform received fee reminders** until the quota reset. The cron route catches the exception, logs `logWorkerFailure("reminders", …)` and returns 500, so the only symptom would have been a failing cron with no product-visible signal.

### S2-022 — one school's late-fee failure aborted the sweep for every school
| Field | Detail |
|---|---|
| Severity | **High** (cross-tenant blast radius **on the money path**: later schools silently receive no penalty) |
| Original problem | `run_late_fees_all()` loops over every active school with an active late-fee rule and called `_apply_late_fees(v_school, auth.uid(), p_on)` **with no exception handler**. Any error for one school terminated the whole call, so every school ordered after it silently received **no penalty for the day** — with no record that they were skipped. Found by contrast: `run_auto_invoicing()` *does* wrap its per-school call (`begin … exception when others … v_failed`), so this loop was the outlier rather than a design decision. |
| Affected files | `db/migrations/20261203000057_late_fee_sweep_containment.sql` (new), `tests/db/fee-engine.test.mjs` |
| Root cause | A multi-tenant batch job without per-tenant containment (identical class to S2-018 and S2-021). The pattern had already been solved in this repo — it simply was not applied consistently to every sweep. |
| Remediation | Wrap the per-school call in `begin … exception when others`, count into a new `v_failed`, `raise warning` with the school id and message, and return `failed` in the summary so the cron route and operators can see partial failure. The raise still happens and is still recorded — containment does not weaken any guard. |
| Regression test | 2 new tests in `fee-engine.test.mjs` (suite now **35**): the sweep contains per-school failures (handler present **inside** the loop, `failed` counted and reported, happy path reports `failed = 0` while still applying penalties), plus a **reference test that `run_auto_invoicing` keeps its own containment** so a future edit cannot remove the protection from the job that already had it. Verified the new test bites (red against the pre-fix body). |
| Verification | `test:migrations` fresh + upgrade (39 base + 62 upgrade) exit 0; applied → **101** migrations. Live probe: `{"schools":2,"penalties_applied":2,"failed":0}`, both schools penalised. ACL preserved (`postgres`, `authenticated` — the platform-admin UI path still works). `test:db` **381/381**. |
| Commit | see §C session entry 9 |
| Status | **VERIFIED (structural containment)** |

**Honest limitation.** This containment **cannot be proven by forcing a failure**. Every write path it touches
is fully constrained (`late_fee_rules` penalty/frequency/grace checks; `financial_adjustments` amount,
kind/direction and reason checks) and `finance_immutable()` refuses *all* mutation of
`financial_adjustments`, so there is no legitimate way to make one school raise mid-sweep without disabling a
guard — which I will not do. Evidence is therefore: the handler is present and correctly scoped (asserted on
the live function body), the precedent it mirrors is itself asserted, and the happy path is execution-verified.
I recorded this as **structural**, not full, rather than implying a forced reproduction.

**Why it matters even so.** The penalty is a percentage of the overdue balance applied on a schedule. A school
skipped for a day is not retried automatically for that period — `_apply_late_fees` claims each
`(invoice, rule, period_key)` once — so a skipped school under-charges relative to policy, and the ledger shows
no gap. That is a money-path correctness issue, even though unlike S2-021 nothing is lost that was already
committed.

### S2-023 — the 12-scenario evidence could not outlive the sandbox (verification durability)
| Field | Detail |
|---|---|
| Severity | **Medium** (process/integrity, not runtime: exit condition 4 was satisfiable only inside one agent session) |
| Original problem | Section 2 exit condition 4 requires reproducible evidence for the 12 adversarial scenarios. The R1 evidence was recorded as eight probe scripts under `.cache/` — and `.cache/` is **git-excluded** (`.git/info/exclude:8`), so none of it is in the repository. A future session inherits a ledger claiming PASS with no way to re-run it. Re-running all eight against current `master` confirmed the results still hold, but that confirmation lived only in a terminal. |
| Affected files | `tests/db/section2-settlement-concurrency.test.mjs` (new), `tests/s8n/section2-settlement-concurrency.test.mjs` (new), `package.json` (`test:concurrency`), this ledger |
| Root cause | Evidence was captured as **transcripts** instead of **executable tests**. The `.cache/` probes were never promoted because every `tests/db/` suite runs in one rolled-back transaction, and a single-connection suite physically cannot observe a lock held by another session — so the hardest scenario had no home. |
| Remediation | Two suites, split by what each can actually prove. (1) `tests/db/section2-settlement-concurrency.test.mjs` — single-session proofs that belong in the fast rolled-back suite: single-use token, allocation cap, replay idempotency, over-balance preservation, and a full rounding grid. (2) `tests/s8n/section2-settlement-concurrency.test.mjs` + `npm run test:concurrency` — the existing migration-harness pattern (create disposable DB, migrate, probe, drop) so fixtures can be **committed** and a genuine second session can observe a genuine lock. |
| Regression test | 8 new permanent tests (5 + 3). Promoted from the git-excluded probes, so scenarios 7 and 10 are now reproducible from the repository alone. |
| Verification | `test:db` **381 → 386**; `test:concurrency` **3/3**; `typecheck`, `lint`, `test` 245, `test:auth` 13, `test:storage` 9 all exit 0. |
| Commit | see §C session entry 10 |
| Status | **VERIFIED** |

**A test I had to weaken, and why that is the honest outcome.** My first cross-session test asserted
"an uncommitted settlement blocks a second session **on the invoice row**". I sabotaged the migration source
(removing the invoice-level `FOR UPDATE` from `20261203000052`) and re-ran: the test **still passed**,
because the settlement also updates `gateway_orders` and `payments`, whose row locks are held for the rest of
the transaction. So that test proves *serialisation against an in-flight settlement*, not the invoice row
specifically. I renamed it to match what it proves and added a **structural** test that does fail when the
lock is deleted — verified both directions:

| Saboteur | Structural test | Serialisation test |
|---|---|---|
| invoice `FOR UPDATE` deleted from the migration | **FAILS** (correct) | still passes (row locks elsewhere) |
| migration restored | passes | passes |

**A claim I had to correct in my own earlier record.** S2-016 was written up as "**no** zero or negative
installment" on the strength of 15 hand-picked cases. Sweeping the full grid shows the algorithm splits in
integer **cents**, so the **sum is always exact** and no part is ever negative — but it emits **zero-value**
installments whenever `total_cents < count`:

| count | smallest totals that produce a zero-value installment |
|---|---|
| 3 | 0.01, 0.02 |
| 7 | 0.01 … 0.05 |
| 11, 13 | 0.01 … 0.05, 0.10 |
| 24 | 0.01 … 0.05, 0.10, 0.20 |

The earlier "never zero" statement was **wrong** and is corrected in the test comment. It is recorded as a
**documented limitation, not repaired**: such a plan is only reachable for economically negligible invoices
(a sub-cent per installment) and `_invoice_engine` skips `total <= 0`, while changing the split algorithm
would alter a protected, finance-sensitive calculation for no real-world benefit. **S2-016 stays
`NOT_A_DEFECT_WITH_EVIDENCE` on its money claim (exact sums, no drift, no negative), with the zero-installment
edge now stated explicitly rather than denied.**

### S2-024 — a housekeeping failure aborted the whole money-reconciliation run
| Field | Detail |
|---|---|
| Severity | **High** (money path: pending settlements simply stop being reconciled, with no alert) |
| Original problem | `src/app/api/cron/platform-sync/route.ts` begins each run by deleting expired settlement tokens. That cleanup was wrapped in `try/catch`, and the catch did `return NextResponse.json({error}, {status: 500})`. The catch was correct — it replaced an earlier `.catch(() => undefined)` that hid failures entirely — but it made housekeeping **fatal to the run**: a lock on `settlement_verifications` or one transient error stopped every pending platform settlement from being reconciled until the next hourly run, and the ledger would show an ordinary-looking 500. |
| Affected files | `src/app/api/cron/platform-sync/route.ts` |
| Root cause | Two independent concerns in one failure domain. The loop below is carefully per-order contained (`try/catch` around each `reconcilePlatformOrder`), so the *money* work was already isolated — only the housekeeping call could take the run down. This is the same class as **S2-021/S2-022** (one school's error aborting the sweep), one layer up: in the route rather than in the PL/pgSQL. |
| Remediation | Cleanup failure is logged via `logWorkerFailure` and reported as `cleanup_failed: true` in the run tally, then reconciliation **proceeds**. Nothing is swallowed (the original defect) and nothing unrelated is fatal (this one). |
| Regression test | `tests/unit/section2-worker-isolation.test.mjs` (3 tests): cleanup failure must not return a 5xx or return early; the failure must still be logged; and each per-order reconciliation must stay inside a `try` block so the property cannot silently regress. |
| Bite evidence | Reverted the route to `HEAD`: **2 of 3 tests red**. Restored the fix: **3/3 green**. |
| Verification | `unit` **245 → 248**, `test:db` 386, `test:concurrency` 3, `test:auth` 13, `test:storage` 9, `typecheck`, `lint`, `build` all exit 0. |
| Status | **VERIFIED** |

**Checked and found already correct (no change).** The other five cron routes (`invoices`, `reminders`, `sms`,
`platform-renewals`, `late-fees`) wrap a *single* RPC and return 500 on failure — correct there, because the
entire run is one unit and there is no later work to protect. `invoices`, `reminders` and `late-fees` are
already school-isolated inside SQL by S2-021/S2-022.

**Area G (logging/secrets) re-checked, no defect.** No payment path logs a token, secret, key, phone or email;
the school webhook logs only `Buffer.byteLength` and explicitly documents why the payload is never logged.

### S2-025 — a refunded invoice was silently unpayable (gap in coverage, not in code)
| Field | Detail |
|---|---|
| Severity | **Medium** — the behaviour was already correct; the *contract* was unpinned, so the next edit could break it without any test noticing |
| Original problem | Area E (refunds/reversals) re-audited end to end. `reverse_payment` flips `payments.status` to `reversed` and inserts into `payment_reversals`, but does **not** touch `payment_allocations` — that is the append-only audit trail. The balance is restored only because `invoice_balances` sums allocations `where p.status = 'confirmed'`. Probe: balance 0 → 10000 → 0 with a successful re-payment, i.e. the code is right. But `section1-cycle-r4` only pinned that a refunded payment **blocks void_invoice**; `security.test` pins permission and double-reversal. **Nothing asserted that a reversed invoice becomes payable again.** |
| Affected files | `tests/db/section2-money-integrity.test.mjs` (+1 test) |
| Root cause | The reversal path was tested for *authorisation* and for *blocking void*, but not for the money consequence that matters to a bursar: after a refund the parent owes the money again and can pay it. A future change to the balance view, or `record_payment` counting raw allocations, would break that silently in one direction and could double-count money in the other. |
| Remediation | No production change — correct as written. Added a permanent test asserting both directions: balance 0 → full (reversed payment stops counting, allocation **retained** for audit) → 0 again via a second accepted payment, with both allocations present and only the confirmed one counting. |
| Bite evidence | Replaced `invoice_balances` with a copy that drops the `p.status = 'confirmed'` filter: **2 tests red** (this one plus the existing integrity suite's invariant). Restored the view: **21/21 green**. |
| Verification | `tests/db/section2-money-integrity.test.mjs` 20 → **21**; full `test:db` below. |
| Status | **VERIFIED** |

**Session 5 close-out — full gate sweep at `HEAD`**

| Command | Environment | Result | Notes |
|---|---|---|---|
| `npm run typecheck` | Node 22.22.3 | **PASS** exit 0 | |
| `npm run lint` | Node 22.22.3 | **PASS** exit 0 | |
| `npm run test` | Node 22.22.3 | **PASS** 248/248 | was 245; +3 for S2-024 |
| `npm run test:db` | disposable PG 16.16 :55432 | **PASS** 388/388 | was 381; +5 S2-023, +1 S2-025 |
| `npm run test:auth` | disposable PG | **PASS** 13/13 | |
| `npm run test:storage` | disposable PG | **PASS** 9/9 | |
| `npm run test:migrations` | disposable PG (creates/drops DB) | **PASS** exit 0 | fresh-DB path |
| `npm run test:migrations:populated` | disposable PG | **PASS** exit 0 | upgrade path |
| `npm run check:rls` | disposable PG | **PASS** exit 0 | |
| `npm run audit:rls` | disposable PG | **PASS** exit 0 | |
| `npm run runtime:preflight` | least-privilege login | **PASS** exit 0 | |
| `npm run auth:preflight` | disposable PG | **PASS** exit 0 | |
| `npm run build` | Node 22.22.3 | **PASS** exit 0 | |
| `npm run test:concurrency` | **disposable PG (creates/drops its own DB)** | **PASS** 3/3 | new gate, S2-023 |
| `npm run verify:neon-runtime` | hosted Neon | **BLOCKED_ENVIRONMENT** exit 2 | `not_a_hosted_neon_endpoint` — no hosted endpoint in the sandbox. Owner-only acceptance. |

Production/provider acceptance remains **NOT VERIFIED** (no deploy, no real provider call performed).

### Areas re-audited with no defect found (evidence recorded so it is not re-litigated)

**A — payment/provider trust.** Re-walked both webhook routes. Secret handling fails closed (503 when
unconfigured), the school secret can never fall back to `CRON_SECRET`, bodies are measured in **bytes**, and
the school callback is deliberately *non-authoritative* — the body is never persisted or acted on, and never
logged (only `byteLength`), because it may carry phone numbers and transaction ids. Server-side polling is the
only settlement path. Unchanged from Sessions 3-4; no drift.

**F — entitlements/quotas.** Both capacity counters are guarded **atomically** at the SQL level, not by
read-then-write:

| counter | guard |
|---|---|
| students | `insert … on conflict do update … where active_students + p_delta <= max_students returning school_id into v_ok` |
| staff | same shape |
| sms | same shape, keyed `(school_id, usage_month)` |

The plpgsql variables are read **after** the locking upsert, so a concurrent request cannot pass on a stale
count (consistent with `quota-integrity.test.mjs`'s real two-session `Promise.allSettled`). Quota release on
failure was re-probed: a `failed` SMS returns the reservation to 0, while `ambiguous` **stays counted** —
correct, because the provider may already have been paid. Both directions already pinned by
`quota-integrity.test.mjs:19`, so no new test was needed.

**C — state machines (gateway orders).** `gateway_orders_status_check` allows
`pending|processing|paid|failed|cancelled|expired|refunded`. One latent gap: the `provider` check still permits
the **retired** `'selcom'`, because `20261130000001` migrated rows and switched `create_gateway_order()` to a
hardcoded `'azampay'` literal but did not tighten the constraint. Probed for reachability and found **none**:
`authenticated` holds only `SELECT` on the table (a direct insert is refused `42501`), every order is created by
the SECURITY DEFINER function with the literal, and `payment_gateways_provider_check` is `provider = 'azampay'`,
so a school cannot even configure the retired provider. Recorded as a documented latent constraint gap,
**not** a live defect — tightening it is a one-line forward migration with no behavioural change, deferred
rather than smuggled into this cycle.

### S2-026 — late fees evaluate "today" in UTC, not the school's timezone
| Field | Detail |
|---|---|
| Severity | **Low-Medium** — off-by-one-day penalty timing, no money is lost or duplicated, self-correcting (the sweep runs daily) |
| Found by | area **G** (background jobs / time) sweep, which was the least-exercised area in R1 |
| Original problem | `run_late_fees_all(p_on date default current_date)` runs from the 03:30 **UTC** cron with no argument, so `p_on` is the server's `current_date`. The server default is `Etc/UTC`, verified by `show timezone`. Dar es Salaam is **UTC+3**, so `current_date` at 03:30 UTC is the **previous** calendar date there. `_apply_late_fees` then compares `b.due_on + v_rule.grace_days < p_on`, so a penalty that should apply "today" in the school's own day is postponed by one day, and the penalty day-count (`v_start`) is computed one day early. |
| Affected files | `public.run_late_fees_all(date)` / `public._apply_late_fees(uuid,uuid,date)`; contrast `invoice_balances`, which *does* use `(now() at time zone 'Africa/Dar_es_Salaam')::date` |
| Root cause | Two different notions of "today" in one system: the balance/overdue machinery uses a **fixed** Dar es Salaam expression, while the late-fee sweep uses **session-dependent** `current_date`. Demonstrated directly: `set timezone='Pacific/Kiritimati'` moves `current_date` to 2026-12-05 while the fixed expression stays 2026-12-04. `school_settings.timezone` exists and the **UI** honours it (`todayIn(ctx.settings.timezone)`, `formatDateTime(..., timezone)`), but **no SQL** reads it — the finance SQL hardcodes `Africa/Dar_es_Salaam`. So the column is decorative for penalty timing. |
| Why not repaired in this cycle | `20261203000057` (the S2-022 containment fix) rebuilds `run_late_fees_all` *including its signature and default*, so changing the default date expression is a **body change to a just-verified money function**. That must be done deliberately, with the S2-022 per-school containment preserved and the whole gate sweep re-run — not as a drive-by in an unrelated cycle. Also latent: `_apply_late_fees` is `revoke`d from `authenticated`, so no school can supply its own `p_on` and the exposure is bounded to the cron's own clock. |
| Status | **VERIFIED** (fixed in cycle 2 of this session, below) |

**Live exponent note.** The lag only bites for UTC hours **21:00-23:59**, where Dar has already rolled over to the
next day. The cron fires at 03:30 UTC (06:30 Dar), when the two dates **agree** — so today's production
behaviour is unaffected. The bug is real but currently dormant; it becomes live if the schedule moves earlier or
the platform is offered to schools west of UTC+3.

### S2-026 — FIXED: late fees now use each school's own local date
| Field | Detail |
|---|---|
| Migration | `db/migrations/20261203000058_late_fee_school_local_date.sql` (forward only, **102nd** migration) |
| Change | `p_on date default current_date` → `p_on date default null`, and the loop resolves `v_on := coalesce(p_on, (now() at time zone v_tz)::date)` **per school**, with `v_tz` read from `school_settings.timezone` (fallback `Africa/Dar_es_Salaam`). Inside the loop, `v_tz` is reset to null each iteration so one school can never inherit another's zone. An explicit `p_on` still wins, so backfills and tests remain able to pin a date exactly. |
| Contract preserved | **S2-022's per-school `begin … exception when others` containment is reproduced intact.** This mattered concretely: my first version of the migration changed the loop to `for v_school, v_tz in`, and the S2-022 regression test — which anchors on the loop header — went **red**. Rather than relax the protected test, I restored the original loop shape and looked the timezone up *inside* the loop. A comment containing the literal anchor text also had to be reworded, because the test scans the function body. |
| Regression test | `fee-engine` +1 (36 total). Structural: default is no longer `current_date`, the per-school `at time zone v_tz` and the fallback are both present, and the S2-022 handler survives. Behavioural: an explicit date is honoured exactly, and the OLD vs NEW expressions are compared under two session timezones — they agree under UTC (the dormant case) and **diverge** under `Pacific/Kiritimati`, which is precisely the bug. |
| Bite evidence | Reverted the applied function to `default current_date` + `v_on := coalesce(p_on, current_date)`: **1 test red** (`fee-engine` 35/36). Restored: **36/36**. |
| Migration verification | `test:migrations` PASS — *39 prerequisite/base + 63 upgrade, canonical contract, idempotent re-run*; `test:migrations:populated` PASS. Applied to a rebuilt database: **102 migrations**. The runner's checksum guard fired when I edited the file *after* applying it locally, which is correct — I rebuilt the dev DB instead of bypassing the guard. |
| Why one date per school, not one date per run | The sweep spans schools that may sit in different zones. A single run-level date would apply the same calendar day everywhere and re-introduce the bug for any school not in the operator's zone. |
| Status | **VERIFIED** |

**Session 5 outcome — 5 findings, 4 defects fixed, 1 coverage gap closed**

| Issue | Severity | Finding | Outcome | Commit |
|---|---|---|---|---|
| **S2-023** | Medium (process) | the 12-scenario evidence lived only in git-excluded `.cache/` probes, so exit condition 4 could not be re-verified by any later session | two permanent suites + a new `test:concurrency` gate; 8 tests | `45c0632` |
| **S2-024** | High | a settlement-token **cleanup** failure returned 500 and skipped the whole platform reconciliation run | cleanup failure logged + reported in the tally, reconciliation proceeds; 3 tests, verified red when reverted | `c98e97e` |
| **S2-025** | Medium | a reversed (refunded) invoice must be re-payable — behaviour already correct, but **nothing pinned it** | 1 test covering both directions; verified red when the balance view's confirmed-filter is removed | `d79da90` |
| **S2-026** | Low-Medium | late fees evaluated "today" as the server's `current_date` (UTC), not the school's timezone | forward migration `…000058`, per-school local date; 1 test comparing old vs new expression | `96343b2` |
| **S2-027** | — | *test hygiene*: the new concurrency suite passed only because an earlier file had enabled online payments | suite now declares its own gateway fixtures; passes from a freshly migrated DB | `96343b2` |

**Numbers.** Migrations **101 → 102**. `test:db` **381 → 388**. `test` **245 → 248**. New gate
`test:concurrency` **3/3**. Every one of the 14 declared gates re-run at final `HEAD`: 13 PASS,
`verify:neon-runtime` BLOCKED_ENVIRONMENT (no hosted endpoint in the sandbox) — unchanged and owner-only.

**Three corrections to my own earlier record**, all now in the ledger rather than quietly fixed:
the "blocks on the invoice row" test claim (it proves serialisation, not that row), S2-016's "no zero
installment" (zero-value installments do occur when `total_cents < count`; sums remain exact), and the
concurrency suite's hidden dependency on ambient DB state.

**Two places where a protected contract corrected my fix, not the reverse.** The S2-022 regression test went
red when I widened the late-fee loop header, so I restored the loop shape and looked the timezone up inside it;
and the runner's checksum guard refused my post-application edit of the new migration, so I rebuilt the
database instead of bypassing it.

**Still open / not verifiable here:** production and provider acceptance (real AzamPay sandbox contract,
signature and callback format) remain **NOT VERIFIED** — owner-only. `auth:preflight`'s
`DATABASE_TARGET_FINGERPRINT` check remains OWNER_ACTION_REQUIRED.

### S2-028 — my own S2-026 regression test was time-of-day dependent
| Field | Detail |
|---|---|
| Severity | **Medium** (test integrity — a test that fails for reasons unrelated to the code is worse than no test) |
| Found by | Cycle 1 baseline at the start of Session 6: `test:db` came back **387/388** with the S2-026 test red, on a tree whose code had not changed since it last passed |
| Original problem | The S2-026 test asserted that `Africa/Dar_es_Salaam` (UTC+3) and `Pacific/Kiritimati` (UTC+14) disagree about "today", to prove the sweep no longer reads the session clock. **Those two dates coincide for part of every day.** Measured: over a full UTC day the pair matches for **781 of 1440 minutes (~54%)**. It passed when written at 18:42 UTC and failed at 06:18 UTC the next session, with no code change in between. |
| Affected files | `tests/db/fee-engine.test.mjs` |
| Root cause | I proved the *mechanism* at one instant and generalised it — exactly the error I had been auditing elsewhere. The assertion was about the wall clock, not about the behaviour. |
| Remediation | Replaced the pair with **`Etc/GMT+12` (UTC-12) vs `Pacific/Kiritimati` (UTC+14)** — 26 hours apart, so the two calendar dates can never coincide. Verified exhaustively rather than assumed: sampling **every minute of a full UTC day**, the new pair differs in **0 of 1441** samples, while the old pair matches for **781 of 1440**. |
| Stronger evidence | The rewritten test is now **behavioural, not textual**. It sets the school to UTC+14, uses an already-overdue invoice and a real `late_fee_rules` row, runs `run_late_fees_all()`, and reads `late_fee_applications.applied_on`. It asserts the penalty is dated on the **school's** calendar day while the caller's session sits on a different day, then repeats from the opposite side of the globe and asserts the applied date does not move. |
| Bite evidence | Reverting the applied function to `v_on := coalesce(p_on, current_date)` at **06:18 UTC** — the hour at which the old test silently passed — now turns it **red (35/36)**. Restored: **36/36**. |
| Verification | `test:db` **388/388**. |
| Status | **VERIFIED** |

### S2-029 — the eight original protections had no single executable contract
| Field | Detail |
|---|---|
| Severity | **Medium** (regression protection — Section 2 exit condition 5 requires S2-001…S2-008 to be rechecked, but there was no single command that answered it) |
| Original problem | The eight original corrections were protected inside context-specific suites (`section2-money-integrity`, `settlement-concurrency`, `idempotency-key-render`, `online-payments`). Rechecking them meant reading four suites and cross-referencing the ledger — which is exactly the "trust the report, not the code" failure mode this audit exists to prevent. S2-003 in particular had **no test at all**: it was recorded as `NOT_A_DEFECT_WITH_EVIDENCE` and left to prose. |
| Affected files | `tests/db/section2-protected-contracts.test.mjs` (new, 8 tests) |
| Remediation | One file that asserts the contracts as **business invariants against the live database** wherever possible, falling back to source inspection only for TypeScript boundaries that need a live provider to exercise. |
| Coverage | **S2-003** — the `invoices` status CHECK permits only `issued`/`void`, and inserting `'paid'` is refused by the database (`23514`); settlement remains derived, never stored. **S2-002** — a replay returns the *same* payment and creates no second row, while the same key aimed at a *different* invoice is rejected. **S2-006** — the whole-unit amount contract is still enforced inside `create_gateway_order`, while a fractional **manual cash** payment is still accepted (the restriction stays at the provider boundary). **S2-004/005/008** — no `CRON_SECRET` fallback, 503 on missing secret, `Buffer.byteLength(..., "utf8")` on both webhooks (and no `rawText.length` byte measure), idempotency key fixed at render. |
| Bite evidence | Three independent saboteurs, each restoring cleanly afterwards: (a) reintroduced the `SCHOOL_WEBHOOK_SECRET ?? CRON_SECRET` fallback → **S2-004 red**; (b) added `'paid'` to the invoice status CHECK → **2 tests red**, including the attempt to insert a paid invoice; (c) deleted the cross-invoice guard from `record_payment` → **S2-002 red**. Restored: **8/8 green**. |
| Verification | `test:db` **396/396**. |
| Status | **VERIFIED** |

### The 12 adversarial scenarios — permanent test mapping (Session 6)

Exit condition 4 requires evidence for all 12 scenarios. R1 recorded them, but much of that evidence lived in
git-excluded `.cache/` probes (see **S2-023**). This table maps every scenario to a test that runs as part of
`npm run test:db` / `test:concurrency`, so the claim is reproducible from the repository alone. **All 12 now
have permanent coverage**; no scenario depends on a `.cache/` script any more.

| # | Scenario | Permanent evidence | Status |
|---|---|---|---|
| 1 | Duplicate valid webhook → exactly one payment/receipt/allocation | `online-payments.test.mjs` ("replaying a verified settlement is idempotent"); `section2-settlement-concurrency` (replay produces no second effect) | **PASS** |
| 2 | Concurrent duplicate webhook + poll → one settlement | `tests/s8n/section2-settlement-concurrency.test.mjs` — two real sessions, same token, `Promise.all`: exactly one `paid`, loser refused on the token | **PASS** |
| 3 | Invalid/missing signature or bearer → no state change | `section2-money-integrity` (503/401 before any DB write, no `CRON_SECRET` fallback); `section2-protected-contracts` (S2-004 fence) | **PASS** |
| 4 | Valid auth, wrong amount/currency/order/school/invoice → no settlement | `section2-money-integrity`; `unmatched-payments.test.mjs` (cross-invoice, wrong amount, wrong currency, provenance forgery); `settlement-concurrency` (single-use token) | **PASS** |
| 5 | Over / under / partial / late each follow defined behaviour | `section2-money-integrity` (S2-001 over-payment preserved); `settlement-concurrency` (over-balance held, not destroyed); `section2-protected-contracts` (S2-006 boundary) | **PASS** |
| 6 | Same idempotency key across different school/invoice → rejected | `section2-protected-contracts` (replay idempotent **and** cross-invoice reuse refused); `section2-money-integrity` (S2-002) | **PASS** |
| 7 | Two concurrent settlements on one invoice cannot double-pay | `test:concurrency` (three tests: in-flight serialisation, racing settle, structural lock ordering before the balance read) | **PASS** |
| 8 | Duplicate/overlapping cron runs do not duplicate invoices, late fees, reminders, renewals | `billing.test.mjs` ("term generation and the daily job are idempotent"); `fee-engine` ("each run twice… apply exactly once per week", "duplicate period row rejected — overlapping cron safety"); `platform-settlement` (renewal idempotency) | **PASS** |
| 9 | Unmatched resolution cannot credit another school's or a closed/paid invoice | `unmatched-payments.test.mjs` (cross-school, wrong payment, reused payment, already-resolved, evidence required); S2-025 reversal test | **PASS** |
| 10 | Fee calc and installment sums exact across rounding edges | `section2-settlement-concurrency` ("sum exactly at every edge, never negative" — full grid); `fee-calculator` unit suite | **PASS** |
| 11 | Entitlement only after trusted settlement or authorised platform action | `section1-tenant-boundaries` (owner cannot call `record_platform_payment`/`_platform_apply_payment`, cannot update `school_subscriptions`); `quota-integrity` | **PASS** |
| 12 | Quota races cannot exceed capacity | `quota-integrity.test.mjs` — real two-session `Promise.allSettled`, final slot → one `fulfilled`, loser `54000` | **PASS** |

### S2-030 — the three barriers against a double platform charge were unpinned (area D)
| Field | Detail |
|---|---|
| Severity | **Medium** (no defect found; the protections are correct but none had a permanent test) |
| Found by | area **D** (state machines) — the platform *subscription* invoice machine had replay coverage but no coverage of a second charge on an **already-paid** invoice |
| Original problem | `settle_verified_platform_order` is protected against re-settling the *same* order (`already_settled`) and the same *token* (single use). But a double charge could also arrive as a **second order on an already-paid invoice**, where neither of those fires. Three independent barriers actually stop it, and **none was tested**: (1) `create_platform_checkout` requires `status='issued'`; (2) `_platform_apply_payment` refuses `status <> 'issued'`; (3) `settle_verified_platform_order` parks a charge on a closed invoice as `invoice_not_open` in the review queue rather than applying or discarding it. |
| Affected files | `tests/db/platform-settlement.test.mjs` (+2 tests) |
| Remediation | No production change — all three barriers are correct as written. Added tests pinning each, so a future edit removing any one of them fails loudly instead of silently relying on the other two. |
| Bite evidence | Guard removed from `_platform_apply_payment` → **2 tests red** (including the pre-existing unmatched-refund test, a genuine second-order dependency). `invoice_not_open` branch disabled in `settle_verified_platform_order` → **1 test red**. Each restored to green: **36/36**. |
| Note on a wrong first attempt | My first version of this test asserted that a second settlement must *throw*. It does not, and that is **correct**: the provider really did take the money, so it is parked as `invoice_not_open` for review — the same evidence-preserving rule as S2-001. I corrected the assertion to the real behaviour rather than "fixing" correct code to match a wrong expectation. |
| Verification | `test:db` **398/398**. |
| Status | **VERIFIED** |

### S2-031 — the S2-001 split meets the reversal path (areas B × E): no defect, invariant now pinned
| Field | Detail |
|---|---|
| Severity | **Medium** (no defect found; an unguarded intersection of two previously-fixed behaviours) |
| Found by | area **E** — deliberately probing the *intersection* of S2-001 (over-payment preserved in `unmatched_payments`) and S2-025 (a reversal restores the balance), which neither fix's tests covered together |
| Question asked | If a settlement credits only part of a charge (the invoice absorbed 60 000 of 100 000, the other 40 000 parked for review) and that **payment is then refunded**, does the parked surplus stay claimable? If it did, the school would keep a credit for money it had given back — a double credit reachable by a refund followed by an "apply". |
| How it was reached | Through the **real gateway path**, not a hand-built fixture: order created at the full 100 000 balance, then a 40 000 waiver shrinks the balance, then the charge settles. Measured: `payment 100000 confirmed`, `allocated 60000`, `unmatched 40000 pending_review`, balance `0.00`; after `reverse_payment` the balance returns to `60000.00`. |
| Result | **The double credit is not reachable.** Three independent guards each stop it: (1) resolution requires a payment that is still `status='confirmed'`, and the refunded one no longer is; (2) the parked evidence names 40 000, so supplying a *new* 60 000 payment fails on amount (`Payment does not match verified provider evidence`); (3) a new 40 000 payment cannot even be recorded, because `record_payment` refuses to allocate past the outstanding balance. |
| Affected files | `tests/db/section2-money-integrity.test.mjs` (+1 test) |
| Remediation | **No production change** — the behaviour is correct. Added a permanent test that walks the whole path and asserts every guard, so "simplifying" either the confirmed-status check or the evidence match in `resolve_unmatched_payment` now fails loudly. |
| Bite evidence | Removing both the `status='confirmed'` requirement and the evidence-match branch from `resolve_unmatched_payment` → **test red**. Restored: **22/22**. |
| Note on the residual | The parked surplus stays `pending_review` after its payment is refunded — it is *not* auto-dismissed. That is the conservative outcome (it stays visible for a human decision and cannot be claimed), and matches the documented "unmatched payments are a human judgement" stance. Recorded here so a later session does not mistake it for stuck state. |
| Verification | `test:db` **399/399**. |
| Status | **VERIFIED (no defect — invariant pinned)** |

**Session 6 close-out — full gate sweep at `HEAD`**

| Command | Environment | Result | Evidence | Outstanding |
|---|---|---|---|---|
| `npm run typecheck` | Node 22.22.3 | **PASS** exit 0 | — | — |
| `npm run lint` | Node 22.22.3 | **PASS** exit 0 | — | — |
| `npm run test` | Node 22.22.3 | **PASS** 248/248 | — | — |
| `npm run test:db` | disposable PG 16.16 :55432 | **PASS** 399/399 | was 388 at session start | — |
| `npm run test:auth` | disposable PG | **PASS** 13/13 | — | — |
| `npm run test:storage` | disposable PG | **PASS** 9/9 | — | — |
| `npm run test:migrations` | disposable PG (creates/drops DB) | **PASS** exit 0 | fresh-DB path | — |
| `npm run test:migrations:populated` | disposable PG | **PASS** exit 0 | upgrade path | — |
| `npm run check:rls` | disposable PG | **PASS** exit 0 | — | — |
| `npm run audit:rls` | disposable PG | **PASS** exit 0 | — | — |
| `npm run runtime:preflight` | least-privilege login | **PASS** exit 0 | inspects `session_user` | — |
| `npm run auth:preflight` | disposable PG | **PASS** exit 0 | provider identity check is owner-only | `DATABASE_TARGET_FINGERPRINT` |
| `npm run build` | Node 22.22.3 | **PASS** exit 0 | — | — |
| `npm run test:concurrency` | **disposable PG (creates/drops its own DB)** | **PASS** 3/3 | true two-session settlement | — |
| `npm run verify:neon-runtime` | hosted Neon | **BLOCKED_ENVIRONMENT** exit 2 | `not_a_hosted_neon_endpoint` | needs a non-production Neon test branch |

Production/provider acceptance remains **NOT VERIFIED** — no deploy, no real provider payment, no secret
rotation was performed.

## Session 6 final deliverables

### A. Final audit summary

| Field | Value |
|---|---|
| Starting SHA | `b4b0732` (origin/master `e78b6c6` — PR #37 already merged, trees identical) |
| Final SHA | `fbfb9e4` |
| Issues discovered this session | **4** — S2-028 (test integrity), S2-029 (missing contract coverage), S2-030 (unpinned double-charge barriers), S2-031 (unpinned split×reversal invariant) |
| Real defects repaired | **1** — S2-028: my own S2-026 regression test was time-of-day dependent and was failing `test:db` at session start |
| Coverage gaps closed | **3** — S2-029 (8 tests), S2-030 (2 tests), S2-031 (1 test) |
| No-defect findings proven | **2** — the double-credit path (S2-031) and the double platform charge (S2-030) are both correctly blocked; now pinned |
| Regression tests added | **11** new + **1** rewritten |
| Previously repaired behaviours revalidated | S2-001…S2-008 (new single-file contract), S2-022 containment, S2-025 reversal, S2-026 timezone, plus all 12 adversarial scenarios mapped to permanent tests |
| Migrations | **102** (unchanged — no production change was required this session) |
| `test:db` | 388 → **399** |

### B. Issue closure table (this session)

| Issue | Severity | Root cause | Files changed | Regression test | Final status |
|---|---|---|---|---|---|
| **S2-028** | Medium | the S2-026 test asserted two timezones disagree using a pair (UTC+3 vs UTC+14) whose dates coincide for 781/1440 minutes of every day | `tests/db/fee-engine.test.mjs` | fee-engine (rewritten, behavioural) | **VERIFIED** |
| **S2-029** | Medium | S2-001…S2-008 had no single executable contract; S2-003 had no test at all | `tests/db/section2-protected-contracts.test.mjs` (new) | 8 tests | **VERIFIED** |
| **S2-030** | Medium | three barriers against a double charge on an already-paid platform invoice, none tested | `tests/db/platform-settlement.test.mjs` | +2 | **VERIFIED** |
| **S2-031** | Medium | the S2-001 split × S2-025 reversal intersection was untested (no defect found) | `tests/db/section2-money-integrity.test.mjs` | +1 | **VERIFIED (no defect)** |

### C. Protected-feature verification

Every one proven by a **saboteur**, i.e. the protection was removed and the test was observed to fail before restoring:

| Protection | Saboteur applied | Result |
|---|---|---|
| S2-003 no `paid` invoice status | added `'paid'` to the CHECK | **2 tests red** |
| S2-004 no `CRON_SECRET` fallback | reintroduced the `?? CRON_SECRET` fallback | **1 test red** |
| S2-002 idempotency isolation | deleted the cross-invoice guard | **1 test red** |
| S2-030 double platform charge | removed `_platform_apply_payment`'s status guard | **2 tests red** |
| S2-030 preserved charge | disabled the `invoice_not_open` branch | **1 test red** |
| S2-031 surplus re-credit | removed the confirmed-status and evidence-match guards | **1 test red** |
| S2-026 school-local date | reverted to `current_date` **at 06:18 UTC** | **1 test red** (the old test passed at this hour) |

### D. Test execution matrix

See the Session 6 close-out table above: **13 of 14 gates PASS**, `verify:neon-runtime` **BLOCKED_ENVIRONMENT**.

### E. Remaining risks — classified

- **Unresolved code defects:** **none** in Section 2. No Critical, High or Medium money-integrity defect is open.
- **Infrastructure/environment blockers:** `verify:neon-runtime` — requires a non-production hosted Neon test branch plus `RUNTIME_DATABASE_URL`. No hosted endpoint exists in this sandbox; the verifier correctly refuses local evidence.
- **External provider limitations:** the real AzamPay signature algorithm, callback format and refund API cannot be exercised without a sandbox account. Server-side polling is the only settlement path by design.
- **Owner-only operational acceptance:** `auth:preflight`'s `DATABASE_TARGET_FINGERPRINT`; AzamPay sandbox end-to-end; Vercel deployment pipeline; legacy `enc:v1` secret rotation (`npm run secrets:reencrypt`).
- **Deliberately deferred:** the `gateway_orders.provider` CHECK still permits the retired `'selcom'`. Proven unreachable (schools hold only `SELECT`; every order comes from a SECURITY DEFINER function with an `'azampay'` literal; `payment_gateways` forces `azampay`). Tightening it is a one-line forward migration with no behavioural change; not smuggled into a test-only session.
- **Production/provider acceptance:** **NOT VERIFIED**, unchanged and by instruction.

### F. Final change record

| File | Change |
|---|---|
| `tests/db/fee-engine.test.mjs` | S2-026 test rewritten to be clock-independent and behavioural |
| `tests/db/section2-protected-contracts.test.mjs` | **new** — 8 tests covering S2-002/003/004/005/006/008 |
| `tests/db/platform-settlement.test.mjs` | +2 tests (S2-030) |
| `tests/db/section2-money-integrity.test.mjs` | +1 test (S2-031) |
| `docs/audit-loop/SECTION-2-CONTINUATION-LEDGER.md` | §A baseline, §B S2-028…S2-031, §C session log, §D3 time model, 12-scenario mapping, gate sweep, this section |

**No new migrations** (none were required — every finding this session was a test-integrity or coverage gap, not a code defect). **No uncommitted changes.** Commits `d6850ca`, `ca810c4`, `f844201`, `fbfb9e4` are pushed to `arena/d5b46d4e-new-school-management-saas-dev` and await review.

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

**Session 1 follow-on.** Moved into the next cycle (below).

---

### Session 2 — same day (continuation after S2-009)

**Cycle 2 — Prioritize.** E (refunds/reversals) and D (state machines): the refund state added in
S2-007 is the newest state and therefore the least covered by older guards.

**Cycle 3 — Investigate.** Dumped every function that writes `gateway_orders` and read their guards.
Four of five are correctly scoped to `('pending','processing')`. `sync_gateway_order` had no `refunded`
guard → **S2-010**.

**Cycle 4 — Protect.** Before touching it: `sync_gateway_order` has exactly one caller
(`settle_verified_gateway_order`), no application-role EXECUTE, and `payments_gateway_provenance_only`
guards payment provenance. Captured all three as assertions so a future change cannot silently weaken
them.

**Cycle 5 — Repair.** New forward migration `20261203000047_refunded_order_settlement_guard.sql`
(SQL body copied verbatim from the live definition, only the guard added).

**Cycle 6 — Verify.** Fresh DB + upgrade DB both reach 91 migrations. Probe shows the order and the
parent's page stay `refunded`. `test:db` 349/349.

**Cycle 7 — Regression sweep.** `typecheck` 0 · `lint` 0 · `test` 245/245 · `test:db` 349/349 ·
`test:auth` 13/13 · `test:storage` 9/9 · `test:migrations` 0 · `test:migrations:populated` 0 ·
`check:rls` 0 · `audit:rls` 0 · `build` 0. (All exit codes read directly.)

**Cycle 8 — Record.** S2-010 added above; commit `5ce360d`, pushed.

**Cycle 9 — Prioritize/Investigate (F + B).** Read `run_subscription_renewals()` in full — a money-moving
job I had only ever seen pass. Its dedup is `not exists`. Found **S2-011**.

**Cycle 10 — Reproduce.** Two-connection race matched only intermittently, so I replaced it with a
deterministic cross-session probe (hold an uncommitted invoice, contend from a second session). That
fails 100% pre-fix and passes 100% post-fix.

**Cycle 11 — Protect + Repair.** Before changing `create_platform_invoice()`: checked its only callers
(`run_subscription_renewals` and the platform-admin UI paths), confirmed nothing depended on
duplicate-minting, and pinned the non-admin refusal and the plan-derived price as assertions.

**Cycle 12 — Verify.** Fresh DB → 92 migrations; upgrade path → 92. `test:db` **353/353**; section-2 file
**19/19**. Full matrix re-run with real exit codes: `typecheck` 0 · `lint` 0 · `test` 245/245 ·
`test:auth` 13/13 · `test:storage` 9/9 · `test:migrations` 0 · `:populated` 0 · `check:rls` 0 ·
`audit:rls` 0 · `build` 0.

**Cycle 13 — Investigate (D, discharge).** Resolved the open `public_gateway_order` / `42501` candidate
from §D. Confirmed on the real runtime login, then found it was not a page-only problem but a family:
`gateway_order_config` (gateway verification) and `log_gateway_event` were denied too. **S2-012**.

**Cycle 14 — Protect.** Enumerated every definer the app calls and asked the database which ones the
runtime login cannot execute; checked the existing runtime-role contract suite and the R10 structural
invariants *before* choosing a fix, because `gateway_order_config` returns provider secrets.

**Cycle 15 — Repair.** Grants split by consumer; webhook reads the secret config and writes audit rows
through the worker role; page served by the trusted login.

**Cycle 16 — Verify.** Pre-fix ACL → **0/4**; post-fix → **4/4**. Fresh DB 93 migrations; upgrade path
clean; `test:db` **357/357**. My own first attempt (granting `anon`) was caught by the Section-1 R10-01
test and reverted; the test stayed untouched.

**Cycle 17 — Follow the thread from S2-012 (scope note discharged).** Enumerated the worker contracts the
cron routes call. `invoices`, `reminders` and `platform-sync` already use `withWorkerRole`, and
`platform_overview` / `platform_settlement_actor` are correctly called inside their trusted scopes. The
renewal sweep was the exception → **S2-013**.

**Cycle 18 — Verify.** Test replays the route's real role sequence on the runtime login; bites when the
grant is removed, passes when restored. 94 migrations; `test:db` **358/358**; whole matrix exit 0.

**Outstanding.** Continue A–G (see §D); Neon/Vercel/provider acceptance is owner-only.

---

### Session 3 — Cycle 1..8 (post-merge of PR #34)

**Reconcile.** `git fetch` moved `origin/master` to **`d4fb1c4`** (PR #34, which merged this branch).
`git merge-base --is-ancestor HEAD origin/master` → **true** and `git diff --stat HEAD origin/master` →
empty, so master now contains every S2-009…S2-013 fix; no reset, no rebase, nothing to integrate.
Node 22.22.3 / npm 10.9.8. Database at **94** migrations with the S2-012/013 grants confirmed present
(`public_gateway_order` reachable by the login, `gateway_order_config` **not** grantable to
`authenticated`, `run_subscription_renewals` → `maintenance_service` + `authenticated`).
Baseline gates: typecheck 0 · lint 0 · unit 245/245 · `test:db` 358/358 · auth 13/13 · storage 9/9.

**Prioritize.** All 12 adversarial scenarios already have recorded evidence (Cycle R1 table), so the
remaining value is in areas touched least: **F** (entitlements/quotas) and **G** (background jobs).

**Investigate (G).** Audited every cron route's role path. `invoices`, `reminders`, `platform-sync`,
`r2-cleanup` are sound (the last wraps a bare `pool.connect` in `set local role maintenance_service`).
`late-fees` uses `asPlatformAdmin` + `run_late_fees_all`, which has its own `is_platform_admin()` guard and
**is** executable by `authenticated` — so it works, unlike S2-013. Verified by privilege query, not assumed.

**Investigate (F).** Traced plan resolution. `guard_*_limit` triggers only maintain counters; enforcement is
in `_adjust_capacity`/`_adjust_sms_reservation`, which correctly block via a conditional upsert + `54000`.
The defect was one layer up: **which plan** the limit came from → **S2-014**.

**Protect.** Before editing `_plan_internal`: found its five callers, confirmed `my_plan` is asserted only
for cross-tenant denial in two Section-1 suites, and pinned the onboarding path as its own test so the
legitimate use of the trial fallback cannot be lost by a future "cleanup".

**Repair.** New forward migration `20261203000051_inactive_subscription_capacity.sql` — trial only when no
subscription row exists.

**Verify.** Measured pre-fix 150 vs paid 20; post-fix `null`. New suite **7/7**; reverting the function in a
scratch DB → **5/7 fail**, so the tests bite. Full sweep **365/365**, auth 13/13, storage 9/9.

**Tooling lesson (recorded).** Two of my patches silently no-op'd because the `str.replace` anchor did not
match the file (the helper had been renamed mid-edit). The same class of failure is already in §Errors
("assert occurrence count"); this cycle it cost two debug rounds. All later patches in this session use
`assert s.count(old) == 1` before replacing.

**Outstanding.** Continue A–G (see §D); Neon/Vercel/provider acceptance is owner-only.

**Cycle 9-14 — Investigate (B/E), Repair, Verify.** Targeted concurrency and partial-allocation paths not
covered by the 12 scenario suite. Verified the config-bearing and cron role paths again (`late-fees`,
`r2-cleanup`), then traced `settle_verified_gateway_order`'s three over-balance branches and found the
middle one broken → **S2-015**. Confirmed the one-active-order-per-invoice index makes the two-orders-on-
one-invoice race structurally impossible, so the real exposure was the partial-allocation branch.

**Cycle 15 — Regression sweep (the important one).** `test:db` went **12 red** after the fix. Root cause
was not the settlement logic but `DROP`+`CREATE` resetting the ACL of `record_payment` and
`sync_gateway_order` to the PostgreSQL default (`EXECUTE` to `PUBLIC`, i.e. `anon`). The Section-1 R10-01
test caught it. Restored the exact prior ACLs inside the migration and re-verified them; then updated only
the two test call sites that used the old 8-argument signature. Final: `test:db` **366/366**.

**Tooling lesson added this cycle.** Two patches silently no-op'd because a `str.replace` anchor no longer
matched (the helper had been renamed mid-edit), costing two debug rounds. Every patch in this cycle now uses
`assert s.count(old) == 1` before replacing — and the S2-015 test itself caught a *wrong assertion of mine*
(summing allocations across the whole school instead of the invoice), which is why it is written as an
invariant rather than a snapshot of numbers.

---

### Session 4 — 2026-12-03 (continuation; governance/regression-protection prompt)

**Cycle 1 — Reconcile.** `origin/master` was `38cedfe` (PR #35 merged, carrying S2-014/S2-015).
`git diff --stat HEAD origin/master` empty → local tree identical to master, nothing to integrate.
96 migrations on disk and applied. S2-015 ACLs re-queried live: `anon_rp=false, anon_sgo=false,
auth_rp=true` — the escalation stayed fixed.

**Cycle 2 — Baseline gates.** All exit 0: `typecheck`, `lint`, `test` **245/245**, `test:db` **366/366**,
`test:auth` 13/13, `test:storage` 9/9.

**Cycles 3-6 — Investigate, mostly clearing.** `adjust_invoice` (`decrease` capped at `v_balance`, raises
22023 — a fee reduction can never drive a balance negative), `void_invoice` (refuses any invoice with *any*
allocation, including reversed/refunded), `refund_payment`/`reverse_payment` (permissions, ≥4-char provider
reference, `already reversed` guard, `paid` orders move to `refunded`).

**S2-016 — installment rounding — NOT_A_DEFECT_WITH_EVIDENCE.** 15 awkward cases
(`0.03/3`, `1/3`, `7/7`, `123456.78/13`, `1000000.01/24`): the sum always equals the total exactly, no
installment is zero or negative, and the `installments_sum_check` trigger is present.

**S2-017 — cross-order settlement race — NOT_A_DEFECT_WITH_EVIDENCE.** `settle_verified_gateway_order`
contains `for update` on the invoice rows (added in S2-015) plus a per-order advisory lock; 0 invoices hold
more than one open order. Deterministic two-session probe (`.cache/s2-017-deterministic.mjs`): the second
settlement **blocks** and times out at `{"blocked":true,"code":"57014","ms":1201}`. Before S2-015 only the
per-order lock existed, so two *different* orders could read the same balance — this is now a protected
behaviour.

**Late-fee period keys — clean.** Weekly `(p_on - v_start)/7` and monthly
`extract(year from age())*12+extract(month from age())` match the expected period index across every
boundary case tested; the write is guarded by `on conflict (invoice_id, rule_id, period_key) do nothing`.

**Cycle 7-14 — Investigate (G), Repair, Verify → S2-018.** Tracing the reminder job found three defects in
one function, the most serious being entirely silent: the cron route supplies **no identity**, so
`message_outbox.created_by` (default `auth.uid()`) was NULL and **no reminder SMS had ever been queued**.
The same function also aborted the whole run on `23505` when two runs overlapped, and miscounted schools
because `<> NULL` is NULL. Fixed in `20261203000053` (one forward migration: automation actor, atomic
`on conflict` claim taken *before* the enqueue, `is distinct from`) and locked down with 5 new tests that
execute the function as `maintenance_service` with no identity.

**Cycle 15 — Regression sweep.** `test:db` **371/371** (366 + 5). Confirmed the new tests *bite*: with the
pre-fix body restored they go **2/5**; with the fix, 5/5.

**Cycles 16-20 — Continue (F/G), Investigate, Repair, Verify → S2-019.** Following the S2-018 pattern
deliberately: enumerate every table whose `*_by` column defaults to `auth.uid()`, then find which of those
are written from the worker path. `invoices.created_by` is nullable, so auto-invoicing lost attribution
**silently** — the cron created invoices with `created_by IS NULL` while the human path recorded the user.
Fixed in `20261203000054` with `coalesce(auth.uid(), platform_automation_actor())`, which preserves the human
attribution as a protected behaviour. 4 new tests (2/4 on the pre-fix body). `test:db` **375/375**.

**Cycles 21-24 — Continue (G), Investigate, Repair, Verify → S2-020.** Swept the worker jobs that had not
been exercised under their own roles (`sms_service`, `settlement_service`) — all complete without error.
Tracing the reminder job's unused `v_suppressed` counter found that a withheld reminder left **no record at
all**, so "nothing was due" and "a reminder was deliberately withheld" were indistinguishable. Restored the
suppression record in `20261203000055` with a status-suffixed dedup key so it cannot shadow a real reminder.

**Cycles 25-28 — Continue (G), Investigate, Repair, Verify → S2-021.** Chased the reminder path one step
further: the enqueue fires `guard_sms_limit`, which raises 54000 at the school's monthly allowance. With no
handler, **one tenant at quota aborted reminders for every tenant**. Fixed in `20261203000056` with a
pre-claim quota check plus exception containment, so quota exhaustion degrades one school and is recorded
rather than destroying the sweep. 2 new tests (4 red on the pre-fix body). `test:db` **379/379**.

**Cycles 29-32 — Continue (G), Investigate, Repair, Verify → S2-022.** Applied the multi-tenant containment
lesson to the last sweep that lacked it. `run_late_fees_all` looped over schools with **no** exception
handler, so one school's error denied penalties to every later school — with no record. `run_auto_invoicing`
already had the pattern, which is what made the omission visible. Fixed in `20261203000057`; the precedent
is now itself protected by a test. `test:db` **381/381**.

**Session 5 — 2026-12-03 (continuation; completion-condition audit)**

**Cycle 1 — Reconcile.** `origin/master` had advanced to **`2e68c58`** (PR #36 merged). `HEAD` `985154d` is
an ancestor of it and `git diff --stat HEAD origin/master` is empty, so the tree is identical to master and
nothing needed integrating. 101 migrations on disk and applied. Node 22.22.3, PG 16.16 on :55432.

**Cycle 2 — Baseline.** All exit 0: `typecheck`, `lint`, `test` 245/245, `test:db` 381/381, `test:auth` 13/13,
`test:storage` 9/9.

**Cycles 3-6 — Completion-condition audit, not another defect hunt.** I checked the 12 exit conditions against
the repository rather than against my own notes. Every R1 probe still exists and still reproduces (all eight
re-run against current master: settlement idempotency, concurrency, denial matrix, cron overlap, unmatched
guards, arithmetic, subscription attack, quota race — all PASS; the "Already resolved" lines are the *intended*
negative assertions at the end of that probe, not failures).

**Cycles 7-12 — Repair/Verify → S2-023.** Found that the evidence for exit condition 4 lived entirely in
`.cache/`, which is **git-excluded** — so the claim could not be re-verified by any future session. Promoted the
hardest scenarios to permanent tests, splitting them by what each environment can actually prove: a fast
single-session suite inside `test:db`, and a new `npm run test:concurrency` gate that owns a disposable
migrated database so fixtures can be committed and two real sessions can race. 8 new tests.

**Multi-tenant sweep audit — complete.** All three batch jobs that iterate schools have now been checked
for per-tenant containment: `run_auto_invoicing` (already correct, now guarded by a test),
`run_reminder_generation` (S2-018/S2-020/S2-021) and `run_late_fees_all` (S2-022). The remaining cron jobs
operate on a single tenant, on platform-wide token/lease tables, or reconcile one order at a time
(`platform-sync` catches per-order errors through `bounded()`/`tally.deferred`), so they have no equivalent
per-tenant loop to contain.

**Pipeline contract (added after S2-019).** S2-018's value depends on the *other* half of the SMS pipeline,
so I verified it end to end rather than assuming it: a reminder queued under `maintenance_service` is
**claimable by `sms_service`** via `claim_sms_outbox()`, the claim returns a `claim_token`, and a second
claim does not hand the same row out again. `claim_sms_outbox` uses `FOR UPDATE SKIP LOCKED` and moves the
row to `processing`, so double-send prevention is correct by construction. This is now a permanent test
(S2-018 suite, 6 tests) because the queue contract is what makes the reminder fix useful.
`recover_stale_sms` also completes without error under `sms_service`.

**Audit coverage note.** All seven cron routes were checked for the "no identity" shape; the remaining five
either resolve an actor explicitly (`asPlatformAdmin` sets `request.jwt.claim.sub` to
`platform_automation_actor()`) or write to tables with no `*_by` default. `run_late_fees_all` passes
`auth.uid()` as `p_actor` and is reachable only by a platform admin, so it is identity-bearing by
construction. The worker-path attribution surface is therefore closed at S2-019 for the tables enumerated in
§H. Unit 245/245, `test:auth` 13/13,
`test:storage` 9/9, `test:migrations` + `test:migrations:populated`, `check:rls`, `audit:rls`,
`runtime:preflight` (under the runtime login — see below), `auth:preflight` PARTIAL, `build` — all exit 0 as
classified. `verify:neon-runtime` remains BLOCKED_ENVIRONMENT (`not_a_hosted_neon_endpoint`).

**Gate-runner correction worth keeping.** `runtime:preflight` **failed with exit 1 on the owner connection**
(`inherit_enabled`, `elevated_privilege`, `missing_membership`) and **passes with
`{"ok":true,"loginVerified":true}` only when `DATABASE_URL=$RUNTIME_DATABASE_URL`**. The script inspects
`session_user`; running it as owner is measuring the wrong thing, not a regression. Both results are recorded
in §E rather than reporting only the green one.

---

## D. Outstanding work

| Item | Classification |
|---|---|
| Continue the A–G audit | `IN_PROGRESS` — A–G reached as of Session 4 (S2-001…S2-018). No open code defect known; further cycles belong to Section 3, which is **out of scope by instruction**. |
| `verify:neon-runtime` | `BLOCKED_ENVIRONMENT` — needs a non-production hosted Neon test branch + `RUNTIME_DATABASE_URL`; the verifier is correct to refuse local evidence |
| `auth:preflight` provider/branch identity | `OWNER_ACTION_REQUIRED` — set `DATABASE_TARGET_FINGERPRINT` |
| AzamPay callback/status acceptance, sandbox settlement | `OWNER_ACTION_REQUIRED` — real provider, Production acceptance stays `NOT VERIFIED` |
| Vercel deployment-pipeline verification | `OWNER_ACTION_REQUIRED` / deferred by instruction |
| Outbound refunds | Operationally recorded with provider evidence; no automatic refund API exists. `NOT_A_DEFECT_WITH_EVIDENCE` |
| Legacy plaintext gateway secrets | `OWNER_ACTION_REQUIRED` — rotation (`npm run secrets:reencrypt`) is deferred by instruction |

## D2. State-machine and invariant corrections (Session 4)

`docs/audit-loop/SECTION-2-CYCLE-R1.md` §1 documents the order state machine and four invariants. One of
them went **stale** when S2-015 split a partly-fitting charge, so the authoritative statement is corrected
here (the historical R1 file is preserved untouched, as required).

**Invariant 3, corrected.** R1 said: *"`paid` implies exactly one `payments` row, one `receipts` row and one
`payment_allocations` row for that order's invoice, **or** exactly one `unmatched_payments` row."*
That "or" is no longer true — after S2-015 a single order can legitimately have **both**:

> **Invariant 3 (current).** A `paid` order has exactly one `payments` row and exactly one `receipts` row for
> the amount the provider confirmed. The invoice credit is `sum(payment_allocations)` for that payment, and
> any remainder is in `unmatched_payments`. Therefore, for every settled order:
> `payments.amount = sum(payment_allocations) + unmatched_payments.amount`.
> The three figures are distinct on purpose: the parent really did pay the full amount, but only part of it
> may be creditable.

Measured evidence (Session 3, `S2-015` test): charge 100000 against a 40000 balance →
`payments=100000`, `payment_allocations=40000`, `unmatched=60000`, invoice balance `0.00`, order `paid`.

**Concurrency invariant (verified this session, not assumed).** Settlement serialises on the **invoice** row
lock that S2-015 added. Deterministic two-session probe `.cache/s2-017-deterministic.mjs`: session A holds
`select … from invoices … for update`; session B's settlement blocks and times out at 1.2 s (`57014`) rather
than reading the same balance → **PASS**. Before S2-015 there was no invoice lock (only a per-order advisory
lock), so two *different* orders on one invoice could have read the same remaining balance.

### D3. The time model (current, corrected by S2-026 and S2-028)

"Today" is not one thing in this system, and the distinction is now explicit because two different expressions
coexisted and produced a real defect:

| Question | Correct expression | Where |
|---|---|---|
| Is this invoice overdue, for display and balance? | `(now() at time zone 'Africa/Dar_es_Salaam')::date` — a **fixed** expression, independent of the caller | `public.invoice_balances` |
| Which day should a penalty be charged for? | `(now() at time zone <school's timezone>)::date`, resolved **per school** from `school_settings.timezone` with a `Africa/Dar_es_Salaam` fallback | `public.run_late_fees_all(date)` |
| Did a human mean a specific day (backfill, replay, test)? | the explicit `p_on` argument, which always wins | `run_late_fees_all(p_on)` |

**Never use bare `current_date` for a business date.** It follows the *session* `TimeZone` (the server default is
`Etc/UTC`), so it silently changes meaning with the connection. Demonstrated: `set timezone='Pacific/Kiritimati'`
moves `current_date` a day ahead while `(now() at time zone …)` does not.

**Related test-quality rule (S2-028).** A test may only assert that two timezones *disagree* if their offsets
differ by more than 24 hours. `Africa/Dar_es_Salaam` vs `Pacific/Kiritimati` differ by 11 hours, so their dates
coincide for **781 of 1440 minutes** of every day — a test built on that pair passes by luck. `Etc/GMT+12` vs
`Pacific/Kiritimati` are 26 hours apart and differ in **0 of 1441** samples.

## E. Test execution matrix (Session 4 final — all 14 gates re-run)

| Command | Environment | Result | Evidence | Outstanding problem |
|---|---|---|---|---|
| `npm run typecheck` | Node 22.22.3 | **PASS** (exit 0) | — | — |
| `npm run lint` | Node 22.22.3 | **PASS** (exit 0) | — | — |
| `npm test` | Node 22.22.3 | **PASS** 245/245 | unit suite | — |
| `npm run test:db` | disposable PG 16.16 :55432 | **PASS** 388/388 | +20 tests across Session 4-5 | — |
| `npm run test:auth` | same | **PASS** 13/13 | — | — |
| `npm run test:storage` | same | **PASS** 9/9 | — | — |
| `npm run test:migrations` | disposable PG 16 (creates/drops DBs) | **PASS** (exit 0) | fresh + upgrade to **101**; canonical contract + idempotent re-run | — |
| `npm run test:migrations:populated` | same | **PASS** (exit 0) | — | — |
| `npm run check:rls` | same | **PASS** (exit 0) | — | — |
| `npm run audit:rls` | same | **PASS** (exit 0) | — | — |
| `npm run test:concurrency` | **disposable PG 16 (creates/drops its own DB)** | **PASS** 3/3 | new gate: true cross-session settlement serialisation | must not be pointed at a hosted DB — it creates and drops a database |
| `npm run build` | Node 22.22.3 | **PASS** (exit 0) | — | — |
| `npm run runtime:preflight` (runtime login) | `DATABASE_URL=$RUNTIME_DATABASE_URL` | **PASS** exit 0 `{ok:true,loginVerified:true,findings:[{code:"ok"}]}` | evaluates `session_user` | must be run with the runtime login, never the owner |
| `npm run runtime:preflight` (owner login) | owner `DATABASE_URL` | **FAIL** exit 1 — recorded, not hidden | `inherit_enabled`, `elevated_privilege`, `missing_membership:authenticated`, `membership_inherit_enabled` ×3 | **not a regression**: the script inspects `session_user`, so the owner connection is the wrong subject. Running it as owner measures the owner, not the runtime role. |
| `npm run auth:preflight` | local | **PARTIAL** | schema/role checks pass | `DATABASE_TARGET_FINGERPRINT` **OWNER_ACTION_REQUIRED** |
| `npm run verify:neon-runtime` | local | **BLOCKED** `unverified/not_a_hosted_neon_endpoint` | verifier refuses local evidence | needs a non-prod hosted Neon branch + runtime login |

## F. Issue closure table (this session)

| Issue | Severity | Root cause | Files changed | Regression test | Final status |
|---|---|---|---|---|---|
| **S2-009** | Medium | deleted eslint directive; evidence hidden by a piped tail | src/components/ui/Form.tsx | behaviour test re-run with guard removed | **VERIFIED** |
| **S2-010** | Medium | settlement core lacked a refunded guard | db/migrations/…000047 | section2-money-integrity S2-010 (3) | **VERIFIED** |
| **S2-011** | Medium | read-then-insert renewal dedup allowed double billing | db/migrations/…000048 | section2-money-integrity S2-011 (4) | **VERIFIED** |
| **S2-012** | High | public page + gateway config unreachable by the runtime login | db/migrations/…000049, webhook.ts, dal/payments.ts | public-payment-reachability (5) | **VERIFIED** |
| **S2-013** | Medium | renewal sweep unreachable from its cron route | db/migrations/…000050, platform-admin.ts, cron route | public-payment-reachability (1) | **VERIFIED** |
| **S2-014** | Medium | inactive subscription fell back to the larger trial allowance | db/migrations/…000051 | section2-subscription-entitlements (7) | **VERIFIED** |
| **S2-015** | High | a gateway charge that only partly fit an invoice vanished | db/migrations/…000052 | section2-money-integrity (S2-015) | **VERIFIED** |
| **S2-018** | High | reminders never queued (no identity → `created_by` NOT NULL violation); concurrent run aborted the whole job on 23505; first school uncounted | db/migrations/…000053 | section2-reminder-generation (9) | **VERIFIED** |
| **S2-021** | High | one school's SMS quota (54000) aborted the reminder sweep for every tenant | db/migrations/…000056 | section2-reminder-generation (+2) | **VERIFIED** |
| **S2-022** | High | one school's late-fee error aborted the penalty sweep for every later school | db/migrations/…000057 | fee-engine (+2) | **VERIFIED (structural)** |
| **S2-031** | Medium | a refunded payment's parked surplus must never be re-creditable — no defect found, three guards confirmed, invariant previously untested | tests/db/section2-money-integrity.test.mjs (+1) | section2-money-integrity (22) | **VERIFIED (no defect)** |
| **S2-030** | Medium | the three barriers against a double charge on an already-paid platform invoice were all unpinned | tests/db/platform-settlement.test.mjs (+2) | platform-settlement (36) | **VERIFIED** |
| **S2-029** | Medium | the S2-001…S2-008 protections had no single executable contract; S2-003 had no test at all | tests/db/section2-protected-contracts.test.mjs (new) | section2-protected-contracts (8) | **VERIFIED** |
| **S2-028** | Medium | the S2-026 regression test used a timezone pair whose dates coincide for ~54% of every day, so it failed for wall-clock reasons, not code reasons | tests/db/fee-engine.test.mjs | fee-engine (rewritten) | **VERIFIED** |
| **S2-026** | Low-Medium | late fees evaluated "today" as the server's `current_date` instead of the school's timezone; dormant at the 03:30 UTC schedule | db/migrations/…000058 | fee-engine (+1) | **VERIFIED** |
| **S2-025** | Medium | a reversed (refunded) invoice is re-payable; the balance view must exclude reversed payments — behaviour correct, contract unpinned | tests only | section2-money-integrity (+1) | **VERIFIED** |
| **S2-024** | High | a settlement-token cleanup failure returned 500 and skipped the entire platform reconciliation run | src/app/api/cron/platform-sync/route.ts | section2-worker-isolation (3) | **VERIFIED** |
| **S2-023** | Medium (process) | the 12-scenario evidence lived only in git-excluded `.cache/` probes, so exit condition 4 could not be re-verified by a later session | 2 new test files, `package.json` | section2-settlement-concurrency (5) + s8n concurrency (3) | **VERIFIED** |
| **S2-020** | Low-Med | reminder suppression left no record; `suppressed` counter always 0 | db/migrations/…000055 | section2-reminder-generation (+1) | **VERIFIED (partial)** — branch not execution-forcible |
| **S2-019** | Medium | auto-invoicing ran with no identity, so `invoices.created_by` (nullable) was silently NULL — automated invoices had no author | db/migrations/…000054 | section2-invoice-attribution (4) | **VERIFIED** |
| **S2-015** | High | partly-fitting gateway charge was rolled back and lost | db/migrations/…000052 | section2-money-integrity S2-015 (1, invariant-based) | **VERIFIED** |

## G. Protected-feature verification (revalidated this session)

Every previously repaired behaviour was re-exercised by the full `test:db` run (**371/371**) after each
change, not assumed. Specific re-checks performed deliberately when the change touched shared code:

* **S2-001 overpayment/one-active-order** — re-ran after S2-015: the fully-settled over-payment path and the
  new partial path both hold the surplus in `unmatched_payments`. `gateway_orders_one_active_per_invoice`
  confirmed present, which is what makes the two-orders-on-one-invoice race structurally impossible.
* **S2-002 idempotency isolation** — `record_payment` was changed (new optional trailing parameter); the
  idempotency-key tests still pass, including key reuse against a different invoice and identical retries.
* **S2-003 / S2-004 / S2-005** — untouched; suites green.
* **S2-006 whole-unit guard** — not applied to manual cash (no manual path was changed).
* **S2-007 refund terminality** — re-asserted after the `settle_verified_gateway_order` rewrite: refunded
  orders still return a typed refusal and record `rejected_after_refund`.
* **S2-008 idempotency key from first render** — untouched; unit suite green.
* **S2-009 lint suppression** — `eslint .` still exit 0 (the suppression is still in place).
* **S2-010 refunded core** — re-ran after the signature extension; refusal + durable event + no app-role
  EXECUTE all still hold.
* **S2-011 renewal uniqueness** — re-ran; the index and idempotent worker behaviour are intact.
* **S2-012/S2-013 grants** — re-queried after S2-015's drops: `public_gateway_order` reachable by the login,
  `gateway_order_config` still denied to `authenticated`, `run_subscription_renewals` still
  `maintenance_service` + `authenticated`.
* **Section 1** — R10-01 proved its worth by catching an ACL reset I introduced; the whole Section-1 db
  suite is green.
* **S2-014 entitlement fallback** — re-ran after S2-018; `_plan_internal` was not touched, 7/7 still pass.
* **S2-015 partial settlement + invoice lock** — re-ran; the `for update` on invoice rows is still present
  and S2-017's blocking probe still reproduces, which is why it stays a protected contract rather than a
  one-off fix.
* **S2-019 human attribution** — re-ran after the fix: billing a school as an authenticated owner still
  records that owner's id, not the automation actor. Written as the *first* assertion in the new test file
  because the fallback must never override a real identity.
* **S2-018 worker contract** — `runtime-role-contract` still asserts `maintenance_service` can execute the
  job and `settlement_service` cannot; the ACL query after the `CREATE OR REPLACE` shows the grant set
  unchanged (`postgres`, `maintenance_service` only — `anon` still refused).
* **Audit immutability** — re-confirmed the hard way: attempting to delete fixture rows was refused by
  `audit_logs_immutable()` (42501). The guard is working, and I routed around my own fixtures instead of
  relaxing it.

## H. Remaining risks (classification)

* **Unresolved code defects:** none known at Critical/High/Medium after S2-019. Latent items are documented
  and tested rather than open: the gateway advisory lock is per-order (mitigated by the one-active-order
  index *and* the S2-015 invoice `for update`), and `sync_gateway_order` remains owner-only by design.
* **Newly surfaced this session (S2-018, S2-019) — fixed, and now swept:** a background job writing to a
  column that defaults to `auth.uid()` records NULL (if nullable → silent) or fails (if NOT NULL → loud).
  Both variants were found and fixed. The surface was then enumerated exhaustively rather than by memory:
  25 columns default to `auth.uid()`; 17 are NOT NULL (loud) and 8 nullable (silent). Of these, the ones
  written from a worker path were `message_outbox.created_by` (S2-018) and `invoices.created_by`
  (S2-019) — both fixed. `financial_adjustments.created_by`, `payments.recorded_by`,
  `receipts.issued_by`, `payment_reversals.reversed_by` and `platform_subscription_payments.recorded_by` are
  all reached only from identity-bearing paths (`_apply_late_fees` takes an explicit `p_actor`; the payment
  RPCs require an authenticated actor). **No open instance of this pattern is known.**
* **Dev-DB hygiene:** the shared disposable instance carries fixture schools from earlier probes that cannot
  be removed (`audit_logs` is append-only and FK-references them). They are neutralised
  (`status='suspended'`, stages inactive) and the DB reports **0 active school+stage pairs**, so they cannot
  affect job results. A future session should build probes inside a transaction, or use a scratch database.
* **Infrastructure/environment blockers:** `verify:neon-runtime` (**BLOCKED_ENVIRONMENT** — needs a
  non-production hosted Neon branch with the least-privilege runtime login; the verifier correctly refuses
  to treat a local server as evidence).
* **External provider limitations:** AzamPay callback/status acceptance and sandbox settlement cannot be
  exercised here (**OWNER_ACTION_REQUIRED**); outbound refunds are operationally recorded only — no
  automatic refund API exists, and this is `NOT_A_DEFECT_WITH_EVIDENCE`.
* **Owner-only operational acceptance:** `DATABASE_TARGET_FINGERPRINT` for `auth:preflight`; production
  deployment verification; rotation of any legacy plaintext gateway secrets (`secrets:reencrypt`), deferred
  by instruction.
* **Deliberately deferred:** nothing in Section 2 is deferred for convenience. **Production acceptance
  remains NOT VERIFIED.**

## I. Final change record (Session 4 — latest)

> **Deliverable summary:** `docs/audit-loop/SESSION-4-SUMMARY.md` — start/end SHAs, issue closure table,
> protected-feature verification, 14-gate test matrix, classified remaining risks, and the change record.


* New migrations: `20261203000051_inactive_subscription_capacity.sql`,
  `20261203000052_partial_settlement_allocation.sql` (90 → 96 total across the whole Section 2 effort).
* New tests: `tests/db/section2-subscription-entitlements.test.mjs` (7), plus `S2-015` in
  `section2-money-integrity.test.mjs` (1) — 8 new tests this session.
* Updated tests: two signature references in `section2-money-integrity.test.mjs`, one in
  `online-payments.test.mjs` (old 8-arg `sync_gateway_order`).
* Docs: this ledger (S2-014, S2-015, activity log, matrices).
* Commits: `56065e4` (S2-014), `7d6632f` (S2-015), `e51e2df` (Session 3 docs) → merged as `38cedfe`
  (PR #35).

### Session 4 additions

* New migrations: `20261203000053_reminder_generation_actor_and_dedup.sql`, `20261203000054_invoice_engine_actor_attribution.sql`, `20261203000055_reminder_suppression_visibility.sql`, `20261203000056_reminder_sms_quota_isolation.sql`, `20261203000057_late_fee_sweep_containment.sql` (96 → **101**). One forward
  migration, transactional, `CREATE OR REPLACE` only — no object is dropped, so no ACL repair is required;
  grants verified unchanged (`postgres`, `maintenance_service`; `anon` refused). Rollback note is in the
  migration header: reverting would restore a job that never queues, so it is not a safe rollback.
* New tests: `tests/db/section2-reminder-generation.test.mjs` (**9**) and `tests/db/section2-invoice-attribution.test.mjs` (**4**) — 366 → **381** db tests. Verified to
  bite (pre-fix body → 2/5) and to pass with the fix (5/5).
* Probes (`.cache/`, not committed): `s2-016-installment.mjs` (rounding, 15/15 clean),
  `s2-017-deterministic.mjs` (invoice-lock serialisation, PASS), `s2-018-live.mjs` (real cron path),
  `s2-018-reminder-race.mjs`.
* Docs: this ledger — S2-018 register entry, Session 4 activity log, §D2 invariant correction, §E all 14
  gates, §F closure table, §G protected-feature revalidation, §H risks. `SECTION-2-CYCLE-R1.md` left
  untouched (historical).

---

## Session 7 — 2026-12-03: the CI failure, and retiring the Selcom provider

Two owner requests arrived after Session 6 closed: **(1)** GitHub CI is red on
`CI / Database and identity` and `CI / Required checks` — explain and fix it; **(2)** remove every
trace of Selcom payments without damaging anything. Both are recorded here because both changed
shared behaviour and both needed evidence, not assertion.

### S2-032 — CI had never once passed, and the reason was provisioning order

**Status: VERIFIED.**

`CI / Required checks` is not an independent failure. It is the aggregator job
(`Enforce every mandatory independent gate`) and it can only fail when a dependency fails. The
real failure is `Database and identity`, and within it exactly one step: `Run database integration
tests`. Quality, Security, Build and Browser were green on every run.

Proving this needed the actual CI errors, and the usual routes to them are dead from this sandbox:
`gh run view --log-failed`, `gh api …/logs` and `gh run download` all return `EOF` (network policy
blocks the results receiver and blob storage). `gh api
repos/…/check-runs/<id>/annotations` **does** work, and it named two distinct test failures in run
`47487961869` (sha `e78b6c6`):

| Annotation | Meaning |
| --- | --- |
| `operator: notStrictEqual`, `expected: '2026-12-05'`, `actual: '2026-12-05'` in `fee-engine` "the late-fee sweep evaluates today in the school's timezone" | the S2-028 defect (a time-of-day–dependent assertion of my own) was still present in the merged tree. **Already fixed** in `d6850ca` this audit. |
| `'42501' !== 'OK'`, `public_gateway_order must be executable by the runtime login itself` at `tests/db/public-payment-reachability.test.mjs:38` | a genuine **permission** failure, not a test defect. |

The second one is the interesting one, and it is a real bug rather than a flake.

**Root cause.** `20261203000049_public_payment_page_reachability.sql` grants `EXECUTE` on
`public_gateway_order(text)` and `gateway_order_config(text)` to the runtime login by *discovering*
the login at migration time:

```sql
select rolname from pg_roles where rolcanlogin and pg_has_role(oid,'authenticated','member') …
```

If no such role exists yet, the DO-block no-ops and logs `grants stay role-only`. On a fresh cluster
that is exactly what happens, because the CI job runs `npm run migrate` **before**
`npm run db:provision-runtime` — and it has to, because the provisioning script deliberately refuses
to run against an unmigrated database (it checks for `public.schema_migrations` first). So the login
is always created *after* the only migration that grants it anything, and nothing ever re-grants.

Locally this never showed. `pg_roles` is **cluster-wide**: the login `shuledesk_app_test` already
existed from earlier work, so the discovery query found it and granted correctly. That is why the
suite was 399/399 here and red on every CI run — the local evidence was real but not
*representative*, which is the trap that hid this for three sessions.

**Reproduction, on a genuinely fresh cluster.** Deleting the login from the shared cluster is not
possible (objects depend on it in six other databases), so I stood up an empty cluster with the
vendored `initdb`/`pg_ctl` in `.cache/pg-dist` on a throwaway port and confirmed `0` runtime logins
before migrating. The CI sequence then reproduced the annotation exactly:

| Stage | `test:db` |
| --- | --- |
| migrate only (login absent, as in CI) | 391 pass / **6 fail** — `runtime-role-contract` (3), `public-payment-reachability`, the acceptance ACL check, and the dispatcher test |
| + `alter role better_auth_runtime login` + `db:provision-runtime` | **399 / 399** |

Six failures, one cause: every one of them needs the runtime login to hold a function grant that
nothing had applied.

**Fix.** Two parts, both forward-only.

1. `db/migrations/20261203000059_runtime_login_grant_reassertion.sql` — an idempotent DO-block that
   grants `EXECUTE` on those two functions to every non-superuser, non-`BYPASSRLS`, `rolcanlogin`
   role that is a member of `authenticated`, plus `public.reassert_runtime_login_grants()`
   (`SECURITY DEFINER`, `search_path = ''`, revoked from `public`, `anon` and `authenticated`) so the
   rule can be re-applied at will without re-running schema history.
2. `scripts/provision-runtime-role.mjs` now calls it as a new step `[5/5]`, immediately after
   memberships. Provisioning is the one place that is guaranteed to run after the login exists, so
   this makes the outcome **independent of migrate/provision ordering** — which is the actual
   defect. No permission is widened: the grant goes to the same least-privilege login the migration
   was already trying to grant to, and the function is not executable by any application role.

**Verification on the fresh cluster (real execution).** After `migrate` → `alter role … login` →
`db:provision-runtime`:

```
[5/5] runtime login function grants re-asserted (1 login)
OK: shuledesk_app_test satisfies the runtime role contract.
```

`public-payment-reachability` 5/5, and `test:db` **399/399**. The whole database job was then run in
CI order on that cluster — `auth:target-fingerprint`, `auth:preflight`, `runtime:preflight`
(`{"ok":true,…}`), `runtime-role-contract` 5/5, `test:migrations`, `test:migrations:populated`,
`test:auth` 13, `test:storage` 9, `test:db` 399/399 — all PASS. The job that had never passed passes.

One honest caveat: this was proven on a disposable local PostgreSQL 16 cluster built to match the CI
service container, not by a green GitHub run. A push to `main`/`master` (or a PR) is the only way to
close that last step, and this branch does not trigger CI by design (`on: push [main, master]`), so
**the GitHub run itself remains NOT VERIFIED.** The root cause, the fix and the local reproduction are
complete; the remote confirmation is owner-side.

### S2-033 — the retired Selcom gateway identity was still a permitted value

**Status: VERIFIED.**

The audit at Session 6 recorded this as *deliberately deferred*: `gateway_orders_provider_check`
still read `CHECK (provider IN ('selcom','azampay'))` long after Selcom was replaced by AzamPay. It
was provably unreachable — schools hold only `SELECT` on `gateway_orders`, every row is created by
`create_gateway_order()` with a literal `'azampay'`, and `payment_gateways` forces `azampay` — so
tightening it changed no behaviour and could not honestly be smuggled into a test-only session.

The owner has now asked for the provider to be gone, which makes this in-scope. Measured first, on a
fully migrated database:

| Check | Result |
| --- | --- |
| `gateway_orders` rows with `provider='selcom'` | **0** |
| `gateway_orders` rows with `provider='azampay'` | 0 |
| `payment_gateways` distinct providers | none (empty) |
| application-code references | **0** — the only two were comments, now neutralised |
| insert path for a non-service role | none (`SELECT` only) |

So no financial history existed to protect, and none was touched.

**What changed.**

- `db/migrations/20261203000060_retire_selcom_provider.sql` — narrows the CHECK to
  `provider = 'azampay'` and adds a constraint comment. It **refuses to run** if even one row still
  carries the retired identity (`raise exception … % gateway_orders row(s) still carry it`), so on a
  database we have not measured it stops rather than validating-or-rewriting. It never rewrites
  financial data. Rollback is lossless and quoted in the header: drop the constraint and re-add
  `IN ('selcom','azampay')`.
- The two application comments (`src/lib/payments/gateway.ts`, `src/lib/payments/webhook.ts`) were
  reworded. **The guard itself was not touched:** `webhook.ts` still rejects any order whose
  `gateway_provider !== 'azampay'` with a 409, and the comment now says why it stays generic — it must
  reject *any* non-AzamPay identity stored on an order, including a retired one. Removing that guard
  because the provider name is gone would have been a security regression dressed up as cleanup.
- Migration `20261130000005_restore_historical_selcom.sql` is **untouched**. It is applied history and
  the rule is forward-only; the retirement is expressed as the new migration rather than by editing it.

**Verification.** `tests/db/retired-provider.test.mjs` (3 tests) pins the contract at the constraint,
at the row, and over live data. Positive and negative proof by probe on a rolled-back transaction:

```
selcom   -> rejected  23514 gateway_orders_provider_check
azampay  -> rejected  23503 gateway_orders_school_id_student_id_fkey   (passes the provider check)
```

AzamPay still satisfies the provider domain; the foreign key is what stops the probe row, which is the
expected outcome for a synthetic row. Saboteur check — re-widening the constraint to
`IN ('selcom','azampay')` turned **2 of 3 red**; restoring it returned 3/3. Fresh-DB and
upgrade-path migration verification both pass (39 prerequisite/base + **65** upgrade, canonical
contract, idempotent re-run).

**Documentation.** Six root-level apply guides (`MERGE_GUIDE.md`, `FINAL_APPLY_GUIDE.md`,
`PRODUCTION_READINESS_FIXES.md`, `PRODUCTION_READY_APPLY_GUIDE.md`,
`SECURITY_FIXES_APPLY_GUIDE.md`, `STAGE1_REMOVAL_INVENTORY.md`) carried most of the remaining
references. They are manifests from the AzamPay cut-over that instruct the operator to `rm -f` paths
under `supabase/migrations/` — a directory that **does not exist in this repository**, and that no
script, test, workflow or document linked to. They were moved with `git mv` to
`docs/archive/superseded-apply-guides/` (byte-identical, history preserved, with a README explaining
why and pointing at current guidance) rather than deleted. `docs/IMPROVEMENTS-2026-11-29.md` is a real
record of shipped work, so it was updated in place with a note that these notes predate the switch
instead of being discarded. `docs/audit-loop/SECTION-1-CATALOG.local.json` was **regenerated** from
the migrated schema by its own generator (`scripts/section1-catalog-snapshot.mjs`), not hand-edited:
156 policies, 250 functions, 97 triggers, 7 roles, 4 memberships, zero references, and it now reports
the tightened constraint.

Remaining references are all intentional: the applied migrations that record the history, the new
retirement migration, its test, this ledger, and the archive. Nothing executable references the
retired provider.

### Session 7 gate sweep

Node 22.22.3, PostgreSQL 16, disposable local databases, CI-equivalent environment. All 15 gates:

| Gate | Result | Count |
| --- | --- | --- |
| `typecheck` | PASS | — |
| `lint` | PASS | — |
| `test` | PASS | 248 |
| `test:db` | PASS | **402** (399 + 3 new) |
| `test:auth` | PASS | 13 |
| `test:storage` | PASS | 9 |
| `test:concurrency` | PASS | 3 |
| `test:migrations` | PASS | 39 + 65 upgrade |
| `test:migrations:populated` | PASS | — |
| `check:rls` | PASS | — |
| `audit:rls` | PASS | 0 violations |
| `runtime:preflight` | PASS | `{"ok":true,"findings":[{"code":"ok"}]}` |
| `auth:preflight` | PASS | fingerprint supplied |
| `verify:neon-runtime` | **BLOCKED_ENVIRONMENT** | exit 2, no hosted target reachable |
| `build` | PASS | — |

**14 of 15 PASS. One BLOCKED_ENVIRONMENT** (`verify:neon-runtime` needs a reachable hosted database;
unchanged from Session 6 and not an application defect). Production and provider acceptance remain
**NOT VERIFIED**, and the GitHub-side confirmation of S2-032 remains owner-side.

### Session 7 change record

- **New migrations:** `20261203000059_runtime_login_grant_reassertion.sql`,
  `20261203000060_retire_selcom_provider.sql` (103 → **104**). Both transactional and forward-only; a
  new SECURITY DEFINER function that is revoked from every application role, and a narrowing
  constraint guarded against unmeasured data.
- **Changed scripts:** `scripts/provision-runtime-role.mjs` — new step `[5/5]`.
- **New test:** `tests/db/retired-provider.test.mjs` (3).
- **Changed source:** comment rewordings only in `src/lib/payments/gateway.ts` and
  `src/lib/payments/webhook.ts`; no logic changed, and the 409 provider guard is intact.
- **Moved:** six superseded apply guides → `docs/archive/superseded-apply-guides/` (+ README) via
  `git mv`.
- **Updated:** `docs/IMPROVEMENTS-2026-11-29.md` (provider note),
  `docs/audit-loop/SECTION-1-CATALOG.local.json` (regenerated), this ledger.
- **Untouched by design:** `docs/audit-loop/SECTION-2-CYCLE-R1.md` and every already-applied
  migration.

---

## S2-032 — remote confirmation (PR #38): CI is green for the first time

**Status: VERIFIED (was NOT VERIFIED at the time of the local fix).**

The local proof of S2-032 was on a disposable cluster built to match the CI service container,
and it left one honest gap: the GitHub run itself. PR #38
([`#38`](https://github.com/qountau/new-school-management-saas-development/pull/38)) closed it,
because `on: pull_request` is one of the two triggers.

Run `47496286103`, head `cfbb136`:

| Check | Result | Duration |
| --- | --- | --- |
| `Database and identity` | **pass** | 1m25s |
| `Required checks` | **pass** | 2s |
| `Quality` | pass | 41s |
| `Security and repository policy` | pass | 47s |
| `Production build` | pass | 36s |
| `Production browser acceptance` | pass | 2m36s |

Whole run: `completed / success`. The `Database and identity` job ran every step in order —
`npm run auth:preflight`, read-only runtime membership preflight, restricted runtime role
contract, `test:migrations`, `test:migrations:populated`, **`Run database integration tests`**,
`test:auth`, `test:storage` — all green, and the failure-evidence/diagnostics steps were skipped
because there was no failure to capture. Zero annotations on the job that previously carried two.

This is the meaningful part: the same job that failed on `e78b6c6`, `b4b0732`, `2e68c58` and
`985154d` — i.e. on **every run in the repository's history** — passes on a fresh cluster. The
root cause was the provisioning-order dependency, and the outcome no longer depends on ordering.

Two claims testable only by this run are now settled:

- the `42501` on `public.public_gateway_order(text)` was a genuine permission gap and not a
  mis-scoped test — a fresh CI cluster now grants the runtime login correctly;
- `Required checks` really is only an aggregator: with its dependency green it passes in 2s
  without any change to its own logic.

Production and provider acceptance remain **NOT VERIFIED** — nothing was deployed and no real
payment was made.

### Note for future sessions

CI is a genuine gate on this branch **only via a pull request**. Pushes to `arena/*` produce
just Vercel checks, which is why the local-only verification in Session 7 was unavoidable at the
time. If a change touches the database job, open the PR before claiming it is verified.

---

## Session 8 — 2026-12-05: continuation baseline

### A. Execution baseline

| Field | Value |
| --- | --- |
| Repository | `qountau/new-school-management-saas-development` (`origin` verified) |
| Branch | `arena/d5b46d4e-new-school-management-saas-dev` |
| Starting HEAD | `1c618f9` |
| `origin/master` | `fddb4af` (merge of PR #38) |
| Content diff HEAD ↔ `origin/master` | **none** — identical trees |
| Session date/time | 2026-12-05 |
| Node / npm | 22.22.3 / 10.9.8 (matches `engines: node 22.x`) |
| Database | disposable PostgreSQL 16.16 on `127.0.0.1:55432`; `shuledesk_section1_test` |
| Migrations | 104 |
| Test baseline | `test:db` 402, `test` 248, `test:auth` 13, `test:storage` 9, `test:concurrency` 3 |

**Note on the continuation prompt's checkpoint.** The prompt cites remote master merge commit
`cf6fa5ec…` as a December checkpoint. That commit is real — it is the merge of **PR #33**. Master has
since advanced through PRs #34–#38; the current tip is `fddb4af` (PR #38), which already contains all
Session 6 and Session 7 work including the S2-032 CI fix. Nothing is missing locally: this branch's
tree is byte-identical to `origin/master`. Recorded here so a future session does not mistake the
checkpoint for work that was lost.

Previously completed cycles: R1 (S2-001…S2-008), Sessions 3–5 (S2-009…S2-027), Session 6
(S2-028…S2-031), Session 7 (S2-032, S2-033). No issue is `OPEN`, `IN_PROGRESS` or
`FIXED_UNVERIFIED` at this baseline.

### S2-034 — an incomplete fix: the platform checkout route still chose a provider environment by default

| Field | Content |
| --- | --- |
| **Issue ID** | S2-034 |
| **Severity** | **High** (a deployment could take real money to the wrong host, or take none while reporting a payment had started) |
| **Original problem** | `src/app/api/payments/platform/checkout/route.ts` resolved its own provider config as `(process.env.PLATFORM_AZAMPAY_ENVIRONMENT ?? "sandbox") as "sandbox" \| "production"`. The sibling module `platform-settlement.ts` refuses to resolve a config unless the value is explicitly `sandbox` or `production`. |
| **Affected files** | `src/app/api/payments/platform/checkout/route.ts`, `src/lib/payments/azampay/environment.ts` |
| **Root cause** | This is the **same defect as PAY-003**, which `docs/remediation/ISSUE_TEST_TRACEABILITY_MATRIX_2026-12-02.md` records as RESOLVED: *"Platform payment configuration silently selected sandbox when `PLATFORM_AZAMPAY_ENVIRONMENT` was absent."* The fix landed in `platform-settlement.ts` and the protecting test (`tests/unit/environment-contract.test.mjs`) asserts against **that one file by path**. The checkout route never used the settlement module's resolver — it built its own config inline — so the correction never reached it, and the test could not see it. `HOSTS` in `azampay/config.ts` maps the two environments to genuinely different hosts, so the fallback silently selected the sandbox host. The `as "sandbox" \| "production"` cast is what suppressed the compiler from pointing at it, since a string is asserted, never validated. |
| **Remediation** | Added `platformAzamPayEnvironment()` to `azampay/environment.ts` as the platform-side twin of the existing `schoolAzamPayEnvironment()`, on exactly the rule `platformProviderConfig()` already used. The route now returns `null` from `getPlatformAzamPayConfig()` when the environment is absent or unrecognised and answers **503 "Payment provider not configured"**. The bare cast and the implicit `"shule-desk-platform"` app-name default were removed, so a half-configured deployment refuses rather than identifying itself to the provider as something it is not. No permission, amount, or settlement logic changed. |
| **Regression test** | `tests/unit/platform-env-fail-closed.test.mjs` (3 tests): no deployed source coalesces the platform environment to a literal (comment-aware, so the fix's own explanatory comment cannot fail it); the checkout route resolves strictly and does not assert an unvalidated value; both provider-config call sites agree on one rule. |
| **Verification** | `npx tsx --test tests/unit/platform-env-fail-closed.test.mjs` → **3/3 pass**. Saboteur: restoring `?? "sandbox"` → **3/3 red**; restoring the fix → 3/3 pass. `npm test` 248 → **251/251**. `npm run typecheck` exit 0. |
| **Commit** | see Session 8 change record |
| **Status** | **VERIFIED** |

**Protected behaviour confirmed intact.** The school-gateway path already used
`schoolAzamPayEnvironment()` and fails closed; it was not touched. `platformProviderConfig()` in the
settlement module still carries its own identical explicit-enum guard and was not touched; the
existing assertion in `tests/unit/environment-contract.test.mjs` that requires it still passes. No
settlement, amount, idempotency or refund logic was modified — this change only decides whether a
provider config exists at all, and in which direction to fail.

**Why this one matters beyond itself.** PAY-003 was marked RESOLVED on the strength of one file. The
general lesson, recorded here so later sessions apply it: when a defect class is fixed, the check
must be written against *the invariant everywhere it can appear*, not against the file that happened
to contain the instance. S2-034's first test does exactly that — it scans every deployed source file
for the pattern, so a third call site cannot reintroduce it silently.

### S2-035 — one platform bank transfer could be credited twice

| Field | Content |
| --- | --- |
| **Issue ID** | S2-035 |
| **Severity** | **High** (money credited twice against one real bank movement; two receipts issued) |
| **Original problem** | `public.platform_subscription_payments` had no uniqueness protection on the bank's own reference. `record_platform_payment()` was idempotent **only** on the caller-supplied `p_idempotency_key`; a re-keyed retry of the same transfer credited it again. |
| **Affected files** | new `db/migrations/20261203000061_platform_payment_reference_uniqueness.sql`; behaviour of `public.record_platform_payment()` unchanged |
| **Root cause** | The school-fee side solved this long ago with `payments_unique_reference` — `unique (school_id, method, lower(reference)) where reference is not null and method <> 'cash'`. The platform-billing tables were built later and only ever got `unique (idempotency_key)`. Since the key is generated per *attempt*, two attempts at reconciling one bank statement line both look new. |
| **Proof of the defect** | Rolled-back probe: one reference `BANKREF-…`, two separately issued invoices (different periods), two different idempotency keys → **both accepted**, 2 payments, 2 receipts, reference count 2. The same-invoice case *looked* safe, but only by accident: the first credit flips the invoice to `paid`, so the second fails later with `P0002 Invoice not found`. That guard disappears the moment a second invoice is issued — which is exactly what a school with two unpaid periods has. |
| **Remediation** | Partial unique index `platform_subscription_payments_unique_reference` mirroring the school-level contract exactly — same columns, same `lower()` normalisation, same `method <> 'cash'` exclusion, same "unreferenced is unconstrained" rule. The migration first verifies no existing data violates it and **raises with the offending rows named** if any does; it never rewrites, merges or deletes a payment. |
| **Regression test** | `tests/db/section2-platform-reference-uniqueness.test.mjs` (6): duplicate under a new key refused; case-variant refused; same key still idempotent; distinct references both succeed; unreferenced manual payment still allowed; same reference at another school allowed. |
| **Verification** | Probe after fix → second credit refused `23505 platform_subscription_payments_unique_reference`. Test **6/6**. Saboteur (drop index) → the **2 protection tests red, all 4 positive-path tests green**, which is the discriminating result: it proves the tests protect the invariant and not merely the implementation. Restored → 6/6. `npm run test:migrations` → 39 base + **66** upgrade, canonical contract, idempotent re-run. Fresh database: 105 migrations applied, index present. `test:db` 402 → **408/408**. |
| **Commit** | see Session 8 change record |
| **Status** | **VERIFIED** |

**Positive paths explicitly preserved** (the reason the index is partial and normalised rather than a plain unique):
cash/unreferenced payments still unconstrained, so two genuine cash payments of the same amount are
never collapsed; a legitimate retry with the same idempotency key still returns the original payment;
uniqueness stays scoped per school, so two schools quoting the same statement line are unrelated; and
distinct references are always distinct payments. Those four are asserted, not assumed.

### S2-036 — the platform plan-payment reference guard: NOT a defect, and a correction to my own reading

| Field | Content |
| --- | --- |
| **Issue ID** | S2-036 |
| **Severity** | Informational (candidate defect investigated and dismissed) |
| **Hypothesis raised** | Following S2-035, I scanned every money table for a reference-uniqueness guard and read `platform_plan_payments` as having a **plain, non-unique** index (`platform_plan_payments_ref_idx`), with its duplicate protection living only in `platform_record_plan_payment()`'s `exists(...)` check. That would have meant (a) no protection for a direct table write, and (b) a check-then-insert race under concurrency — the same class as S2-035. |
| **How I got it wrong** | My `pg_indexes` query filtered on `indexdef ilike '%unique%'`. `pg_indexes.indexdef` renders as `CREATE UNIQUE INDEX …`, and I had separately eyeballed a trimmed `indexdef` that had been cut at `USING`, hiding the word. The index **is** unique: `20260101000017_platform_admin.sql:41` creates `create unique index … on public.platform_plan_payments (method, lower(reference)) where reference is not null`. |
| **Evidence it is not a defect** | (1) `pg_indexes` re-queried without the broken filter: the index is `CREATE UNIQUE INDEX`. (2) Behavioural probe: a second recording of the same bank reference is refused `22023 That reference has already been recorded`. (3) Placeholder references (`TEST123456`, `000000000000`) are refused by the real `normalize_payment_reference()` rule — so the function is *not* skipping normalisation. (4) Concurrency probe: two sessions racing the same reference, both entering the function — the second **blocked on the subscription row lock** (`for update` on `school_subscriptions`) and hit the 3 s statement timeout with `57014`, leaving exactly **1** row. Serialised correctly. |
| **Residual observation (recorded, not a defect)** | `platform_record_plan_payment()` normalises an existing reference again (`lower(reference) = lower(v_ref)`) when `normalize_payment_reference()` already upper-cases. Today this can only cause a **false positive** — refusing a reference that would already have been rejected by the unique index — and `upper()` is idempotent, so it cannot let a duplicate through. It is redundant, not wrong. I am explicitly **not** changing it: it works, and rewriting a payment path to remove a redundant comparison would be churn against the change-control rule. |
| **Status** | **NOT_A_DEFECT_WITH_EVIDENCE** |

**Recorded because the process matters.** S2-035's lesson was "a fix applied to one site can miss its
siblings", and I applied it too eagerly: the index naming (`…_ref_idx` rather than
`…_unique_reference`) and the separate `exists()` guard made the platform plan-payment path *look*
like the unguarded sibling. It isn't. The general rule this leaves behind: an index's name is not its
definition, and a `pg_indexes` filter is only as good as the string it matches — query the catalogue
for `CREATE UNIQUE INDEX` directly, and confirm dismissal with behaviour, not with naming.

### Session 8 gate sweep

Node 22.22.3, PostgreSQL 16.16 on `127.0.0.1:55432`, disposable databases, CI-equivalent environment.

| Gate | Command | Environment | Result | Evidence |
| --- | --- | --- | --- | --- |
| `typecheck` | `npm run typecheck` | Node 22 | **PASS** | exit 0 |
| `lint` | `npm run lint` | Node 22 | **PASS** | exit 0 |
| `test` | `npm test` | Node 22 | **PASS** | **251** pass / 0 fail (248 baseline + 3 S2-034) |
| `test:db` | `npm run test:db` | disposable PG 16 | **PASS** | **408** pass / 0 fail (402 baseline + 6 S2-035) |
| `test:auth` | `npm run test:auth` | disposable PG 16 | **PASS** | 13 / 0 |
| `test:storage` | `npm run test:storage` | disposable PG 16 | **PASS** | 9 / 0 |
| `test:concurrency` | `npm run test:concurrency` | disposable PG 16, 2 live sessions | **PASS** | 3 / 0 — scenario 7 evidence re-confirmed this session |
| `test:migrations` | `npm run test:migrations` | disposable PG 16 | **PASS** | 39 prerequisite/base + **66** upgrade, canonical contract, idempotent re-run |
| `test:migrations:populated` | `npm run test:migrations:populated` | disposable PG 16 | **PASS** | exit 0 |
| `check:rls` | `npm run check:rls` | disposable PG 16 | **PASS** | exit 0 |
| `audit:rls` | `npm run audit:rls` | disposable PG 16 | **PASS** | 0 violations |
| `runtime:preflight` | `DATABASE_URL=$RUNTIME_DATABASE_URL npm run runtime:preflight` | least-privilege login | **PASS** | `{"ok":true,"loginVerified":true,"findings":[{"code":"ok"}]}` |
| `auth:preflight` | `npm run auth:preflight` | disposable PG 16 | **PASS** | exit 0 |
| `verify:neon-runtime` | `npm run verify:neon-runtime` | — | **BLOCKED_ENVIRONMENT** | exit 2, no reachable hosted non-production Neon branch |
| `build` | `npm run build` | Node 22 | **PASS** | exit 0 |

**14 of 15 PASS, 1 BLOCKED_ENVIRONMENT.** As required by the prompt, a clean build is not offered as
evidence of financial integrity: the money claims above rest on `test:db`, `test:concurrency` and the
saboteur runs recorded per issue, not on the build.

### Areas re-audited this session (evidence recorded so they are not re-litigated)

| Area | What I checked | Outcome |
| --- | --- | --- |
| **A** provider trust | `azampay/webhook/route.ts`, `platform/webhook/route.ts`: bearer from a dedicated secret, fail-closed 503 when unset, no `CRON_SECRET` fallback, body capped in **bytes** not code units, body used only to find an order id, raw payload never persisted | Sound; S2-004/S2-005 intact |
| **A** environment selection | every `PLATFORM_AZAMPAY_*` read | **S2-034 defect found and fixed** |
| **B** replay / idempotency | `issue_settlement_token` + `settle_verified_gateway_order`: token bound to order/amount/currency, consumed under `update … where consumed=false`, then an advisory lock and `for update` on the order; refund check precedes settlement | Sound |
| **C** arithmetic | `percentOf` (BigInt cents, half-up, rejects negatives and >100%) compared against PostgreSQL `round(numeric,2)` on **48** amount×percent pairs | **Agree on every pair** |
| **D** state machine | void-invoice guards, order status guards, `refunded` terminal handling | Sound |
| **E** reconciliation | `resolve_unmatched_payment` (evidence must be `provider_confirmed`, payment must match provider amount **and** currency, must belong to the invoice, must not be reused), `guard_unmatched_application_evidence` trigger | Sound |
| **E** platform references | duplicate bank reference across invoices | **S2-035 defect found and fixed** |
| **E** plan-payment references | uniqueness + race | **S2-036 dismissed with evidence** |
| **G** scheduling | all 7 cron routes vs `vercel.json` — 1:1, ordering coherent (invoices 02:00 → reminders 02:30 → sms 02:45) | Sound |
| **G** token hygiene | `cleanup_settlement_tokens()` exists, is granted only to `settlement_service`, and is invoked by the `platform-sync` cron | Sound |
| **G** logging | `workerFailure()` allow-lists SQLSTATEs and emits only `{worker, category, sqlstate}`; SMS logs emit `{messageId, category}` | No secret or PII leakage |
| **G** time handling | DB session is `Etc/UTC` and the JS `toISOString().slice(0,10)` agrees; per-school local dates are handled in SQL by `run_late_fees_all` (S2-026) | No new divergence; S2-028's lesson applied (I checked the *authority*, not just the call site) |

### Session 8 — issue summary

| ID | Severity | Verdict | Status |
| --- | --- | --- | --- |
| S2-034 | High | platform checkout silently selected the sandbox provider environment (PAY-003 recurrence at a second call site) | **VERIFIED** |
| S2-035 | High | one platform bank transfer creditable twice under a re-keyed idempotency key | **VERIFIED** |
| S2-036 | Informational | suspected plan-payment reference gap — dismissed, index is `CREATE UNIQUE INDEX`, race serialises on the subscription row lock | **NOT_A_DEFECT_WITH_EVIDENCE** |

No Critical issue found. No issue is left `OPEN`, `IN_PROGRESS` or `FIXED_UNVERIFIED`.

### Session 8 change record

- **Changed source:** `src/lib/payments/azampay/environment.ts` (added `platformAzamPayEnvironment()`,
  the platform twin of the existing school resolver — additive, nothing existing altered);
  `src/app/api/payments/platform/checkout/route.ts` (config resolution only).
- **New migrations:** `20261203000061_platform_payment_reference_uniqueness.sql` (104 → **105**).
  Transactional, guard-first, forward-only, rollback = drop the index (lossless).
- **New tests:** `tests/unit/platform-env-fail-closed.test.mjs` (3),
  `tests/db/section2-platform-reference-uniqueness.test.mjs` (6).
- **Untouched by design:** `docs/audit-loop/SECTION-2-CYCLE-R1.md`, every already-applied migration,
  all settlement/amount/idempotency/refund logic, and the S2-001…S2-008 behaviours.

### Session 8 — remote confirmation (PR #39)

CI is a genuine gate on this branch only via a pull request, so the Session 8 work was put through
one rather than declared verified from local runs alone. Run `47498997351`, head `5608c4e`:

| Check | Result |
| --- | --- |
| `Database and identity` | **pass** (1m18s) |
| `Required checks` | **pass** (2s) |
| `Quality` | pass (51s) |
| `Production build` | pass (40s) |
| `Production browser acceptance` | pass (2m48s) |
| `Security and repository policy` | pass (36s) |

The `Database and identity` job is the one that matters here: it migrated a **fresh** cluster to 105
migrations, ran the new partial unique index migration, and passed `test:db` — so S2-035's index is
proven on a clean cluster and on the upgrade path, not only on the working database.

**Section 2 exit condition 13 respected:** what is confirmed by CI is code verification. Production
and real-provider acceptance remain `NOT VERIFIED`; `verify:neon-runtime` remains
`BLOCKED_ENVIRONMENT` (needs a reachable hosted non-production branch); `auth:preflight`
`DATABASE_TARGET_FINGERPRINT` and AzamPay sandbox settlement remain `OWNER_ACTION_REQUIRED`.

---

## Session 9 — 2026-12-05: continuation baseline

### A. Execution baseline

| Field | Value |
| --- | --- |
| Repository | `qountau/new-school-management-saas-development` (`origin` verified) |
| Branch | `arena/d5b46d4e-new-school-management-saas-dev` |
| Starting HEAD | `a2af0c0` |
| `origin/master` | `7cef41a` (merge of **PR #39**) |
| Content diff HEAD ↔ `origin/master` | **none** — identical trees; PR #39 merged `2026-12-05T08:35:50Z` |
| Session date/time | 2026-12-05 |
| Node / npm | 22.22.3 / 10.9.8 (`engines: node 22.x`) |
| Database | disposable PostgreSQL 16 on `127.0.0.1:55432`; `shuledesk_section1_test` |
| Migrations | 105 |
| Test baseline | `test:db` **408**, `test` **251**, `test:auth` 13, `test:storage` 9, `test:concurrency` 3 |

**On the prompt's checkpoint `cf6fa5ec…` (recorded again for future sessions):** that commit is the
merge of **PR #33**, superseded by PRs #34–#39. The current tip `7cef41a` contains every Session 6, 7
and 8 change. Nothing is missing locally — the branch tree is byte-identical to `origin/master`.

Completed cycles: R1 (S2-001…S2-008), Sessions 3–5 (S2-009…S2-027), Session 6 (S2-028…S2-031),
Session 7 (S2-032, S2-033), Session 8 (S2-034, S2-035, S2-036). At this baseline no issue is `OPEN`,
`IN_PROGRESS` or `FIXED_UNVERIFIED`; the outstanding items in §D are environmental or owner-side.

### S2-037 — the verification suite poisoned the plan catalogue it verified against

| Field | Content |
| --- | --- |
| **Issue ID** | S2-037 |
| **Severity** | **High** (test isolation; the plan catalogue offered to operators was 21/24 test fixtures, and the suite's own determinism was broken) |
| **Original problem** | `tests/db/quota-integrity.test.mjs` created three synthetic `subscription_plans` — a `before`-hook `q…`, plus `zero…` and `retired…` created inside tests — and its `after` hook deleted only the first. Two of three leaked on every run. |
| **Affected files** | `tests/db/quota-integrity.test.mjs`, `tests/db/section2-subscription-entitlements.test.mjs`, new `db/migrations/20261203000062_catalogue_plan_shape_guard.sql` |
| **Root cause** | Two independent faults. (1) Fixtures created inside `test()` bodies were never registered for cleanup. (2) The `after` hook could not have worked even for the plan it did try to delete: it deleted the **school** row first, which is refused by `school_memberships.school_id ON DELETE RESTRICT` and by "a school must always keep at least one active owner", and every failure was `.catch(()=>{})`-swallowed. A cleanup that cannot fail silently is the whole point of the fix. |
| **Why it is a real defect, not tidiness** | The two queries that render the plan catalogue — `src/dal/platform.ts:60` and `src/dal/subscription.ts:26` — are `select … where is_active order by sort_order`. Synthetic rows are inserted without `sort_order`, so they take the column default **0** and sort ahead of every real plan. Measured before the fix, that query returned **24 rows: 21 were "Quota test / TZS 0.00 / 20 students" fixtures**, and `trial`, `standard`, `growth` sat at positions 21–23. A platform operator choosing a plan for a school was offered test rows first. |
| **Honest scope** | CI runs `test:db` on a fresh `postgres:16` service container, so **CI never sees this**. It affects long-lived shared databases and development snapshots/seeds taken from one. It also made `test:db` non-deterministic, which is what exposed S2-038 below. |
| **Remediation** | (a) Every fixture is registered in a `created` structure and removed in `after`; the hook now reports failures instead of swallowing them. (b) Fixtures set an explicit `sort_order` (999/998/997) so they can never claim the catalogue's leading position. (c) `20261203000062` adds `guard_plan_is_a_product()`: an **ACTIVE, zero-priced plan at the default sort_order** is refused. Free plans are legitimate and pass by setting a real `sort_order`; inactive/retired plans are untouched. The migration **reports** pre-existing residue in a `raise notice` and modifies nothing. |
| **Regression test** | `tests/db/section2-test-fixture-isolation.test.mjs` (3): every active plan is a real product or a seeded catalogue plan; the exact DAL query returns a real plan first; no synthetic zero-capacity plan is left active. Asserts the invariant, not fixture keys. |
| **Verification** | Before fix: 2/3 red, naming all 21 leaked rows and `qffdaaafc (Quota test) at 0.00` as the first plan offered. Guard probes (rolled back): fixture shape **refused 23514**; free plan at `sort_order=5` **accepted**; paid plan at default sort **accepted**; inactive fixture **accepted**. After fix on a **pristine** database: quota suite 6/6, isolation 3/3. `test:db` on pristine DB **411/411**. `test:migrations` 39 + **67** upgrade; `test:migrations:populated` pass. |
| **Commit** | see Session 9 change record |
| **Status** | **VERIFIED** |

### S2-038 — three entitlement tests only ever passed because of leaked fixtures

| Field | Content |
| --- | --- |
| **Issue ID** | S2-038 |
| **Severity** | **Medium** (tests that could not fail were providing false assurance for S2-014) |
| **Original problem** | `tests/db/section2-subscription-entitlements.test.mjs` selected `the smallest active non-trial plan` from the catalogue and asserted `trial.max_students > that plan`. On a clean database the catalogue is trial 150 / standard 600 / growth 2000, so the smallest non-trial plan is **larger** than trial and the literal assertion `trial > small` can never hold. |
| **How it stayed green** | Leaked 20-seat fixtures from S2-037 satisfied the precondition. The suite was verifying S2-014's behaviour against **test residue**, and the moment the residue was cleaned (S2-037) it failed 3/7. |
| **Root cause** | A test whose precondition is "the production catalogue happens to contain a paid plan smaller than trial" — an assumption about live data, not a fact the test establishes. |
| **Remediation** | The suite now creates the precondition explicitly: one plan `ent_small_plan` (10 students, priced, `sort_order` 900) inside the file's single transaction, resolved by key rather than by "smallest". Nothing survives the suite (the file rolls back in `after`). No production behaviour and no assertion was weakened — the same assertions now run against a precondition that actually exists. |
| **Regression test** | The suite itself: 7/7 on a pristine database, where it previously scored 4/7. |
| **Verification** | Pristine DB: `section2-subscription-entitlements` **7/7**; full `test:db` **411/411**. Shared DB: also 7/7 (no longer dependent on residue either way). |
| **Status** | **VERIFIED** |

**The relationship between these two is the point worth recording.** S2-037 was found by inspecting a
plan catalogue I had no reason to look at. S2-038 was then found *because* fixing S2-037 removed the
contamination that had been hiding it: the suite had been green for months for the wrong reason. Both
fit the same shape — the verification apparatus was passing on residue rather than on evidence — and
neither would have been visible from a CI run, because CI always starts from an empty cluster.

### Session 9 gate sweep

Node 22.22.3, PostgreSQL 16 on `127.0.0.1:55432`, disposable databases, CI-equivalent environment.

| Gate | Environment | Result | Evidence |
| --- | --- | --- | --- |
| `typecheck` | Node 22 | **PASS** | exit 0 |
| `lint` | Node 22 | **PASS** | exit 0 |
| `test` | Node 22 | **PASS** | 251 / 0 |
| `test:db` (pristine DB) | fresh PG 16, 106 migrations | **PASS** | **411 / 0** |
| `test:db` (shared DB) | PG 16 with residue | **2 fail** | both are S2-037 reporting genuine residue — see note below |
| `test:auth` | disposable PG 16 | **PASS** | 13 / 0 |
| `test:storage` | disposable PG 16 | **PASS** | 9 / 0 |
| `test:concurrency` | disposable PG 16, 2 live sessions | **PASS** | 3 / 0 |
| `test:migrations` | disposable PG 16 | **PASS** | 39 prerequisite/base + **67** upgrade, canonical contract, idempotent re-run |
| `test:migrations:populated` | disposable PG 16 | **PASS** | 2 scenarios, 13 row classes, 8 post-upgrade invariants |
| `check:rls` | disposable PG 16 | **PASS** | exit 0 |
| `audit:rls` | disposable PG 16 | **PASS** | 0 violations |
| `runtime:preflight` | least-privilege login | **PASS** | `{"ok":true,"loginVerified":true,"findings":[{"code":"ok"}]}` |
| `auth:preflight` | disposable PG 16 | **PASS** | exit 0 |
| `verify:neon-runtime` | — | **BLOCKED_ENVIRONMENT** | exit 2, no reachable hosted non-production branch |
| `build` | Node 22 | **PASS** | exit 0 |

**The shared-database result is reported honestly rather than hidden.** `test:db` fails 2 of 411 on the
long-lived development database, and both failures are `section2-test-fixture-isolation` doing its job:
that database still contains the 21 leaked fixture plans this session identified. It is a local
environment condition, not a repository defect — a pristine database (which is what CI uses, and what
any new clone gets) scores **411/411**. The residue cannot be removed here because every leaked plan is
still referenced by a leaked test school, and `school_memberships.school_id` is `ON DELETE RESTRICT` by
design; working around that would mean weakening a production guard to tidy a sandbox.

### Session 9 — issue summary

| ID | Severity | Verdict | Status |
| --- | --- | --- | --- |
| S2-037 | High | quota suite leaked `subscription_plans` into the shared DB; the operator-facing plan catalogue was 21/24 fixtures, sorted first | **VERIFIED** |
| S2-038 | Medium | three entitlement tests (S2-014's guards) only passed because of that leaked residue; impossible on a clean catalogue | **VERIFIED** |

No Critical issue. Nothing left `OPEN`, `IN_PROGRESS` or `FIXED_UNVERIFIED`.

### Session 9 change record

- **Changed tests:** `tests/db/quota-integrity.test.mjs` (fixture registry, dependency-ordered cleanup
  that reports instead of swallowing, explicit `sort_order` on fixtures);
  `tests/db/section2-subscription-entitlements.test.mjs` (creates its own small paid plan rather than
  selecting one from live data).
- **New migration:** `20261203000062_catalogue_plan_shape_guard.sql` (105 → **106**). Transactional,
  guard-first, reports but never modifies existing rows; rollback = drop trigger + function, lossless.
- **New test:** `tests/db/section2-test-fixture-isolation.test.mjs` (3).
- **Untouched by design:** every production money path, all S2-001…S2-008 behaviours, all Section 1
  work, `docs/audit-loop/SECTION-2-CYCLE-R1.md`, and every already-applied migration.

### Session 9 — remote confirmation (PR #40)

Run `47501036563`, head `dbc2661`:

| Check | Result |
| --- | --- |
| `Database and identity` | **pass** (1m25s) |
| `Required checks` | **pass** (3s) |
| `Quality` | pass (34s) |
| `Production build` | pass (43s) |
| `Production browser acceptance` | pass (2m52s) |
| `Security and repository policy` | pass (40s) |

This run is meaningful beyond a green tick. The `database` job migrates a **fresh** cluster, so it
executes `section2-subscription-entitlements` against the clean catalogue — precisely the condition in
which those three tests could never have passed before S2-038. Their passing here is independent
confirmation that the suite now establishes its own precondition rather than relying on residue.

It also confirms `20261203000062` applies cleanly on a new cluster (106 migrations) and that the guard
does not reject the real `trial`/`standard`/`growth` catalogue.

**Exit condition 13 respected.** What CI confirms is code verification. Production and real-provider
acceptance remain `NOT VERIFIED`; `verify:neon-runtime` remains `BLOCKED_ENVIRONMENT`;
`auth:preflight` fingerprint and AzamPay sandbox settlement remain `OWNER_ACTION_REQUIRED`.

---

## Session 10 — 2026-12-05: the owner's Neon workaround, audited

### A. Execution baseline

| Field | Value |
| --- | --- |
| Starting HEAD | `2e18243` |
| `origin/master` | **`aa96877`** — PR #40 merged, then a direct commit to master |
| Content diff HEAD ↔ master | `aa96877` only: an edit to `db/migrations/20261203000045_worker_least_privilege_lockdown.sql` |
| Node / npm | 22.22.3 / 10.9.8 |
| Database | disposable PostgreSQL 16 on `127.0.0.1:55432` |
| Migrations at baseline | 106 |

### S2-039 — the worker lockdown's "final verification" verifies one of the seven things it sets

| Field | Content |
| --- | --- |
| **Issue ID** | S2-039 |
| **Severity** | **High** on a hosted branch (a worker role can hold `BYPASSRLS` and the system reports itself locked down); Low locally |
| **Original problem** | `20261203000045` applies seven role attributes in one `alter role … noinherit nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls` statement, then verifies **only `rolinherit`**. Commit `aa96877` wrapped that statement in `exception when insufficient_privilege then raise notice … 'relying on final verification.'` because the Neon branch owner lacks `CREATEROLE`. That is only safe if the final verification covers what the skipped statement sets. It does not. |
| **Affected files** | `db/migrations/20261203000045_worker_least_privilege_lockdown.sql` (owner's file — **not edited by this session**), new `db/migrations/20261203000063_worker_lockdown_full_verification.sql`, new `tests/db/section2-worker-lockdown-verification.test.mjs` |
| **Root cause** | The verification block queries `where rolname in (…) and rolinherit`. `rolinherit` has been `false` on all three worker roles since creation, so that predicate can never be true on a healthy or unhealthy cluster alike — it is vacuous. Meanwhile `rolsuper`, `rolbypassrls`, `rolcanlogin`, `rolcreatedb`, `rolcreaterole` and `rolreplication` are set by the same statement and checked nowhere. |
| **Proof** | Rolled-back probe: with `sms_service` carrying `BYPASSRLS` and `rolinherit = false`, the migration's only attribute check sees **0 violations**, so the migration commits and the role keeps `BYPASSRLS`. On the hosted branch the ALTER is skipped on *every* run by design, so nothing ever corrects it. `BYPASSRLS` makes every RLS policy in the system inapplicable to that role. |
| **Remediation** | New forward migration `20261203000063` (the owner's file is applied and must not be edited). It (1) re-asserts the attributes best-effort, tolerating `insufficient_privilege` for exactly the reason `aa96877` does; then (2) verifies **all seven** and raises `42501` naming every offending attribute if any is wrong — deliberately **not** wrapped in an exception handler, so the failure is loud and fails in the direction of refusing to migrate rather than refusing to lock down; and (3) exposes `public.assert_worker_roles_least_privileged()`, executable by `postgres` only, for preflight reuse. |
| **Regression test** | `tests/db/section2-worker-lockdown-verification.test.mjs` (4): no worker carries an elevated attribute; `BYPASSRLS` specifically absent; the lockdown *chain* references all seven columns; and the database **refuses** to certify a role holding `BYPASSRLS` (behavioural, exercised in a rolled-back transaction). |
| **Verification** | Test 4/4. Saboteur (drop the check function) → test 4 red; restored → 4/4. Fresh database: **107** migrations apply; `test:migrations` 39 + **68** upgrade, idempotent re-run. |
| **Status** | **VERIFIED** (local). The hosted-branch state of the worker roles is `OWNER_ACTION_REQUIRED` — see S2-040. |

### S2-040 — a direct edit to an applied migration now blocks `npm run migrate` on the owner's Neon branch

| Field | Content |
| --- | --- |
| **Issue ID** | S2-040 |
| **Severity** | **High** (documentation/workflow blocker: the branch can no longer migrate) |
| **Original problem** | `aa96877` edited `20261203000045` after it had already been applied to the owner's Neon database. `scripts/lib/migrate.mjs:56` enforces an integrity checksum per applied migration and throws `Migration integrity failure: … checksum changed after application`. |
| **Proof** | Reproduced locally by restoring the pre-edit checksum in `public.schema_migrations` for that file: `npm run migrate` → `Migration integrity failure: 20261203000045_worker_least_privilege_lockdown.sql checksum changed after application`. This is exactly the state of any environment that applied `000045` before `aa96877`, which includes the owner's hosted branch. |
| **Why the guard exists** | It is correct and must not be weakened: it is what stops an already-applied migration from silently diverging between environments. The defect is the workflow that produced it, not the guard. |
| **Remediation** | **Owner action**, because it requires privileged access to the hosted branch and a judgement about that environment's history. The safe, auditable options are: (a) `update public.schema_migrations set checksum = <new sha256> where name = '20261203000045_…'` after confirming the applied body matches the file — i.e. recording the edit deliberately; or (b) on a disposable/reseeded branch, re-apply from a clean cluster. What must **not** happen is deleting the `schema_migrations` row to force re-application, because `000045` is not idempotent enough to re-run blind and the guard would be bypassed twice over. The new `20261203000063` deliberately avoids the same trap by being a *new* file. |
| **Status** | **OWNER_ACTION_REQUIRED** |

**Recorded plainly:** the owner's change was a reasonable response to a real privilege problem, and the
diagnosis in its comment ("if the role is already NOINHERIT, the verification will pass") is accurate
about `rolinherit` specifically. What it missed is that `rolinherit` was already false *by
construction*, so the verification was never going to say anything at all. The correction adds the
missing half rather than reverting the workaround: on a branch owner who genuinely lacks `CREATEROLE`,
tolerating the failed `ALTER` is the only option — but the outcome must then be proven, not assumed.

### S2-041 — the late-fee sweep reports a different date than the one it charged on

| Field | Content |
| --- | --- |
| **Issue ID** | S2-041 |
| **Severity** | **Medium** (wrong audit record; no incorrect money is charged) |
| **Found by** | Running the full DB suite on a freshly provisioned database. The failure is date-dependent, which is why it had survived previous sessions. |
| **Original problem** | `20261203000058` (the S2-026 fix) computes the sweep date per school inside the loop — `v_on := coalesce(p_on, (now() at time zone v_tz)::date)` — and passes that to `_apply_late_fees`. But the JSON it returns builds `'on'` from `coalesce(p_on, (now() at time zone 'Africa/Dar_es_Salaam')::date)`, a hardcoded platform timezone. |
| **Consequence** | The applied penalty and the reported date come from two different calendars. `src/app/api/cron/late-fees/route.ts` returns the object verbatim, so the run's own record can name a day the school was not swept for. Measured on a UTC+14 school while Dar es Salaam was still on the previous date: school day `2026-12-06`, reported `on` `2026-12-05`. |
| **Evidence it is an unfinished edit, not a design choice** | `000058`'s own header states the intent: *"The 'on' field is now the per-school date of the LAST school processed."* The literal predates the change and the summary line was not carried along with it. |
| **Why S2-026's test missed it** | That test stages **one** school, then compares the reported value against *that same school's* date. With a single school the constant and the school's real date may coincide — they always do for a Dar school, and they do for a UTC+14 school whenever Dar has already rolled over. A one-tenant assertion cannot distinguish "per-school" from "platform-constant". |
| **Remediation** | New forward migration `20261203000064` (forward-only: `000058` is on `master` and applied). The loop remembers the date of the last school it visited and the summary reports that; the hardcoded timezone survives only as the empty-sweep fallback. Two deliberate details: the date is recorded **before** `_apply_late_fees`, so a school whose application raises (contained by S2-022) still contributes the day it was attempted for; and an empty sweep keeps its previous result rather than returning null. |
| **Protected contracts re-checked** | S2-022 per-school `begin … exception when others`, `v_failed` counting and the `raise warning` are byte-for-byte unchanged. S2-026 still looks the timezone up inside the loop, still honours an explicit `p_on` exactly, and still falls back to `Africa/Dar_es_Salaam` for a school with no settings row — the regression test asserts on those patterns in the function body. Signature unchanged, so the existing grants are preserved and re-asserted. |
| **Regression test** | `tests/db/fee-engine.test.mjs` → "the sweep REPORTS the school's day, not a platform-wide constant (S2-041)". It stages exactly one rule-carrying school on `Pacific/Kiritimati`, suppresses every other active rule for the duration, and asserts the structural change plus that `sweep.on` equals the date computed independently in that school's zone. Restores all rule states and the school timezone in a `finally`. |
| **Verification** | Full DB suite **416/416** on a provisioned fresh database (previously 415/415 with this test absent and 414/415 with it failing). Saboteur: re-applying the `000058` body turns test 9 red (and the pre-existing S2-026 test red with it); re-applying `000064` returns to green. |
| **Status** | **VERIFIED** (local). |

### Environment findings from this session (not defects)

Recorded because they cost real time and are easy to mistake for regressions:

- **`npm run test:db` needs `npm run db:provision-runtime` first.** Without it, `RUNTIME_DATABASE_URL` points at a login that does not exist and 4 acceptance tests fail with messages that read like authorization defects ("the runtime login can read …", "cannot escalate", "sees only its own tenant"). They are **provisioning**, not security, failures. Both logins (`app_runtime` and `shuledesk_app_test`) must be provisioned.
- **`npm run runtime:preflight` inspects `DATABASE_URL`, not `RUNTIME_DATABASE_URL`.** Run it as `DATABASE_URL="$RUNTIME_DATABASE_URL" npm run runtime:preflight`; run against the owner connection it reports `inherit_enabled`, `elevated_privilege` and missing memberships — all true of an owner login and all irrelevant to the runtime contract.
- **Long-lived databases accumulate pre-fix residue.** The section-1 development database still holds 21 `Quota test` rows inserted before the S2-037 hook fix; they trip the S2-037 catalogue assertions. The S2-037 detector is working correctly — those rows are exactly what it exists to find, and the `000062` migration deliberately does not delete them. On a fresh database the catalogue assertions pass. **Do not read a stale database's failures as a regression**; establish the state on a fresh one.
- **One suite was date-dependent.** S2-041 only fails while the platform default and the school's zone disagree about the date, which is a minority of each day. A green run is not evidence here.

### Session 10 gate results

| # | Gate | Result | Note |
| --- | --- | --- | --- |
| 1 | `npm run typecheck` | **PASS** | |
| 2 | `npm run lint` | **PASS** | |
| 3 | `npm test` | **PASS** | 251/251 |
| 4 | `npm run test:db` | **PASS** | **416/416** on a fresh, provisioned database |
| 5 | `npm run test:auth` | **PASS** | 13/13 |
| 6 | `npm run test:storage` | **PASS** | 9/9 |
| 7 | `npm run test:concurrency` | **PASS** | 3/3 |
| 8 | `npm run test:migrations` | **PASS** | 39 base + **69** upgrade, idempotent |
| 9 | `npm run test:migrations:populated` | **PASS** | |
| 10 | `npm run check:rls` | **PASS** | |
| 11 | `npm run audit:rls` | **PASS** | |
| 12 | `npm run auth:preflight` | **PASS** | |
| 13 | `npm run runtime:preflight` | **PASS** | against the runtime login (`ok: true`) |
| 14 | `npm run migrate` from empty | **PASS** | **108** migrations |
| 15 | Production / real-provider acceptance | **NOT VERIFIED** | out of scope by instruction: no deploys, no real payments |

### S2-042 — one school's reminder failure silently cancelled every other school's reminders

| Field | Content |
| --- | --- |
| **Issue ID** | S2-042 |
| **Severity** | **High** — cross-tenant loss of the revenue-collection path, with no error an operator would connect to the cause |
| **Found by** | Area **G** (background jobs). Asked the S2-039 question of the *other* sweeps: "what does each one claim to guarantee, and is that claim actually enforced?" Comparing the three per-school jobs showed the gap immediately. |
| **Original problem** | `run_auto_invoicing` and `run_late_fees_all` each wrap their per-school work in `begin … exception when others` (the S2-022 fix). `run_reminder_generation` never did. Its only handler catches **`sqlstate '54000'`** — deliberately narrow, so it catches nothing else — and that handler covers just the single outbox insert. Every other failure in the stage → invoice → guardian loops escaped to the caller. |
| **How the comparison was made** | Rather than reading the source by eye, I pulled `pg_get_functiondef` for all four sweep functions and tested each loop body for a handler: `run_auto_invoicing` YES, `run_late_fees_all` YES, `run_subscription_renewals` YES, `run_reminder_generation` **NO**. |
| **Reachable trigger (no privilege required)** | `reminder_stages_template_sms_check` requires only `char_length(template_sms) >= 10`, so a template of **ten spaces** is accepted by the database and saved by the settings UI. Its rendered body then fails `message_outbox_body_check` (≥ 2 characters after `btrim`) with `23514`. A school-configured value, not a contrived injection. |
| **Measured blast radius** | Two active schools, one due-today invoice each, one stage each. The **first** school is healthy and queues its reminder successfully; the **second** has the blank template. Result: `threw: 23514 message_outbox_body_check`, `returned: null`, **healthy school queued: 0**, broken school queued: 0. The healthy school's row was rolled back with the transaction. **A stage that fails anywhere cancels the whole day's reminders.** |
| **Why this is worse than "the bad school is skipped"** | The match is `due_on + offset_days = current_date`. A day that produced no reminders cannot be replayed once the day has passed, so the loss is permanent for that cohort. The cron route answers `500 {"error":"Reminder generation failed"}` (`src/app/api/cron/reminders/route.ts`), which names no school and suggests no cause. |
| **Lineage** | S2-018 (identity), S2-020 (suppression visibility) and S2-021 (quota isolation) were each fixed *inside this function* because one tenant's condition destroyed every other tenant's work. All three are special cases of the general containment that was still missing. |
| **Remediation** | New forward migration `000065`. The body of each **stage** iteration is wrapped in `begin … exception when others`: increment a new `v_failed`, `raise warning` naming the school and stage, and continue. The inner `54000` handler is preserved exactly, because a quota failure is a suppression of *one message* and the rest of that stage must still be evaluated. |
| **Protected contracts** | S2-018: actor still `platform_automation_actor()`, counter still `IS DISTINCT FROM`, claim still **before** the outbox enqueue. S2-020: suppression row still written and counted. S2-021: quota check still precedes the claim; `54000` still contained per message. Return object keeps its four existing keys with unchanged meanings and **adds** `failed` — additive for the route and for every existing assertion. `schools` deliberately still counts stages *visited*, not successes, because redefining it would silently change a counter S2-018 fixed; a caller wanting to know whether anything went wrong reads `failed`. |
| **Regression test** | `tests/db/section2-reminder-generation.test.mjs` → "one school's stage failure does not abort reminders for others (S2-042)": two schools, one with the ten-space template; asserts the job returns an object, `failed >= 1`, the healthy school gains exactly one outbox row, and the failing school gains none. |
| **Verification** | Suite 10/10. **Saboteur:** re-applying `000056`'s pre-fix definition turns test 7 red and everything else green; re-applying `000065` returns to 10/10. Full `test:db` **417/417** on a fresh, provisioned database. |
| **Status** | **VERIFIED** (local). |

**A note on what this cycle actually found.** S2-039, S2-041 and S2-042 are not three unrelated bugs. Each
was a *claim asserted more broadly than it was enforced*: a lockdown that verified one of seven
attributes, a report that stated a day it had not charged for, and a job whose name promises every
school gets its reminders. The productive question across this whole section has been "what exactly does
this code guarantee, and what would prove it?" — not "does it look right?".

### Session 10 — remote confirmation (PR #41)

Local runs are not a gate on their own; the branch is only really verified through a pull
request. Run `47508333961`, head `5445a7c`:

| Check | Result | Time |
| --- | --- | --- |
| `Database and identity` | **pass** | 1m40s |
| `Production browser acceptance` | **pass** | 2m45s |
| `Production build` | **pass** | 42s |
| `Quality` | **pass** | 45s |
| `Security and repository policy` | **pass** | 46s |
| `Required checks` | **pass** | 3s |

The `Database and identity` job steps are the ones that matter, and every one passed:

1. *Fresh migration and isolated auth login* — a clean cluster through all **109** migrations,
   including the three new ones;
2. *Restricted runtime role contract* and *read-only runtime membership preflight*;
3. *Run `test:migrations`* — so `000063`/`000064`/`000065` are proven on the **upgrade** path, not
   only on a fresh apply;
4. *Populated and adversarial upgrade of an existing database*;
5. *Run database integration tests* — the **417**-test suite, on CI's own cluster rather than mine.

This is the check that closes the loop on S2-039 in particular: the lockdown verification is a
migration, and a migration is only trustworthy if it runs on a cluster the developer did not prepare.

**Exit condition 13 still respected.** What CI confirms is *code* verification. Production and
real-provider acceptance remain `NOT VERIFIED`; `verify:neon-runtime` remains
`BLOCKED_ENVIRONMENT` (needs a reachable hosted non-production branch); S2-040, the
`DATABASE_TARGET_FINGERPRINT` item and AzamPay sandbox settlement remain `OWNER_ACTION_REQUIRED`.

---

## Section 2 — consolidated issue closure table (deliverable B)

Every issue raised in Section 2, with its final status. Earlier sessions' rows are reproduced here so a
reader does not have to reconstruct the set from ten separate session sections.

| ID | Severity | Defect | Status |
| --- | --- | --- | --- |
| S2-001 | High | partly-fitting gateway charge was destroyed instead of preserved | VERIFIED |
| S2-002 | High | cross-invoice idempotency-key reuse | VERIFIED |
| S2-003 | High | webhook body read as code units, not bytes | VERIFIED |
| S2-004 | High | provider webhook accepted a `CRON_SECRET` bearer | VERIFIED |
| S2-005 | High | fail-open webhook when its secret was unset | VERIFIED |
| S2-006 | High | settlement could allocate past the outstanding balance | VERIFIED |
| S2-007 | High | settlement token not bound to order/amount/currency | VERIFIED |
| S2-008 | High | settlement token reusable | VERIFIED |
| S2-009 … S2-014 | High | *(Sessions 3–5 — see their sections)* | VERIFIED |
| S2-015 | High | partly-fitting gateway charge rolled back and lost | VERIFIED |
| S2-018 | High | reminder job had no identity, so every enqueue raised 23502 and no reminder could ever be sent | VERIFIED |
| S2-019 | Medium | automated invoices silently had `created_by = NULL` | VERIFIED |
| S2-020 | Low-Med | reminder suppression left no record; `suppressed` always 0 | VERIFIED (partial — branch not execution-forcible) |
| S2-021 | High | one school at SMS quota aborted reminders for every school | VERIFIED |
| S2-022 | High | one school's late-fee error aborted the sweep for every later school | VERIFIED |
| S2-023 | Medium (process) | the 12-scenario evidence lived only in git-excluded probes | VERIFIED |
| S2-024 | High | a token-cleanup failure returned 500 and skipped the whole platform reconciliation | VERIFIED |
| S2-025 | Medium | a reversed invoice re-payable — correct, contract unpinned | VERIFIED (no defect) |
| S2-026 | Low-Med | late fees used the server's date, not the school's | VERIFIED |
| S2-028 | Medium | the S2-026 test's timezone pair coincided for ~54% of each day | VERIFIED |
| S2-029 | Medium | S2-001…S2-008 had no single executable contract; S2-003 none at all | VERIFIED |
| S2-030 | Medium | three barriers against a double platform charge, all unpinned | VERIFIED (no defect) |
| S2-031 | Medium | refunded payment's parked surplus re-creditable — three guards confirmed | VERIFIED (no defect) |
| S2-032 / S2-033 | — | *(Session 7)* | VERIFIED |
| S2-034 | High | platform checkout silently selected the sandbox provider environment | VERIFIED |
| S2-035 | High | one platform bank transfer creditable twice under a re-keyed idempotency key | VERIFIED |
| S2-036 | Informational | suspected plan-payment reference gap — index is unique, race serialises on the subscription row | NOT_A_DEFECT_WITH_EVIDENCE |
| S2-037 | High | the verification suite poisoned the plan catalogue it verified against (21 active test plans offered first) | VERIFIED |
| S2-038 | Medium | *(Session 9)* | VERIFIED |
| **S2-039** | **High** | **the worker lockdown verified 1 of the 7 attributes it set — a skipped `ALTER` leaving `BYPASSRLS`/`LOGIN`/`SUPERUSER`/`CREATEDB`/`CREATEROLE`/`REPLICATION` passed silently** | **VERIFIED** |
| **S2-040** | **High** | **`aa96877` edited an already-applied migration, so `scripts/lib/migrate.mjs:56` now refuses to migrate any environment that applied `000045` first** | **OWNER_ACTION_REQUIRED** |
| **S2-041** | **Medium** | **the late-fee sweep charged on each school's day but reported a hardcoded Dar es Salaam day** | **VERIFIED** |
| **S2-042** | **High** | **one school's reminder stage failure aborted the run and rolled back reminders other schools had already queued** | **VERIFIED** |

**No issue is left `OPEN`, `IN_PROGRESS` or `FIXED_UNVERIFIED`.** The single non-verified code-adjacent
item is **S2-040**, which is an owner-side environment reconciliation, not a defect in the repository:
the guard that fires is correct and is deliberately left unweakened.

### Section 2 exit conditions — status (§11)

| # | Condition | Status | Basis |
| --- | --- | --- | --- |
| 1 | Section 2 scope complete (areas A–G) | **MET** | every area re-audited; A, C, E and G each produced at least one finding |
| 2 | Continuation ledger maintained | **MET** | this document, session by session |
| 3 | 14 verification gates run with accurate status | **MET** | Session 10 table above; production explicitly `NOT VERIFIED` |
| 4 | 12 adversarial scenarios have reproducible evidence | **MET** | permanent test mapping table; all PASS, none depend on `.cache/` |
| 5 | S2-001…S2-008 protected | **MET** | single executable contract (`section2-protected-contracts`), plus saboteur-checked fixes this session |
| 6 | No authorization weakened | **MET** | no policy, grant or role relaxed; `000063` and `000065` both *re-assert* their grants |
| 7 | Forward-only migrations | **MET** | `000062`–`000065` all new files; the one already-applied file edited was edited by the **owner**, not by this session, and is left byte-identical |
| 8 | Fresh-DB and upgrade verification | **MET** | 109 migrations from empty; `test:migrations` 39 base + 70 upgrade, idempotent; confirmed again by CI on its own cluster |
| 9 | No destructive operation performed | **MET** | no reset, clean, force-push or dropped database object; every probe ran inside a rolled-back transaction |
| 10 | No test weakened to obtain green | **MET** | no assertion removed or relaxed; three tests were **added**, and each was shown to bite via a saboteur |
| 11 | Code defects distinguished from environment/owner blockers | **MET** | §"Environment findings" and S2-040 |
| 12 | Production/provider acceptance honestly reported | **MET** | `NOT VERIFIED` throughout; no deploy, no real payment |
| 13 | No production deploy or real provider payment | **MET** | none performed |
| 14 | Deliverables A–F produced | **MET** | audit summary and closure table (this section), protected-feature verification, test execution matrix, remaining risks, change record |

---

## Session 11 — 2026-12-05: deep pass on the money path

### A. Execution baseline

| Field | Value |
| --- | --- |
| Starting HEAD | `716609c` → fast-forwarded to `4b4632c` |
| `origin/master` | **`4b4632c`** — merge of **PR #41** (2026-12-05T10:40:12Z) |
| Content diff HEAD ↔ master | **none** — trees identical before this session began |
| Migrations at baseline | 109 |
| Baseline `test:db` | **417/417** — green before anything was touched |

### S2-043 — a school's currency could be changed after invoices existed, making every invoice unpayable

| Field | Content |
| --- | --- |
| **Issue ID** | S2-043 |
| **Severity** | **High** — a permissions-satisfying owner action permanently orphans the whole fee ledger, and the resulting error blames the wrong thing |
| **Found by** | Area **C** (arithmetic/money). Asked where currency comes from: every money function derives it from `school_settings` at call time. That made "what happens if the derivation input changes?" the obvious next question. |
| **Reachability** | `authenticated` holds a **column-level** `UPDATE` grant on `school_settings.currency`, and the row policy `school_settings_update` permits `has_permission(school_id,'settings.manage')`. So a school owner can change it with a plain `UPDATE` — no escalation, no unusual call. Verified: `owner changed currency: true`. |
| **Measured** | One issued invoice for 100000.00 TZS. Owner sets USD. Then a full-amount payment through `record_payment`: `record_payment's currency filter (USD) matches 0 invoice(s)`, and the call fails `22023: Payment exceeds the outstanding balance by 100000.00`. |
| **Two distinct harms** | (1) Every existing invoice becomes unreachable by the payment path, permanently — `invoices_guard` and `payments_guard` correctly refuse to rewrite an issued invoice's or a confirmed payment's currency, so nothing ever heals. (2) The error is **false**: the payment exactly equals the balance. It sends the operator to the invoice, the amount and the student, never to the setting changed an hour earlier. |
| **Remediation** | `000066`: `guard_school_currency_changes()`, a `BEFORE UPDATE OF currency` trigger on `school_settings`. No-op when the value is unchanged; **allowed** when the school has no invoices, payments or expenses (onboarding must keep working); refused `42501` otherwise, naming the counts and hinting that existing rows are never rewritten. |
| **Why a trigger, not a revoke** | A column revoke would not stop a definer function or an operator session. Test 7 proves the guard holds for both. |
| **Why refuse rather than convert** | Conversion means rewriting issued invoices, confirmed payments and provider-reconciled receipts at an invented exchange rate — fabricating financial values, which this audit must not do. |
| **Regression test** | `section2-school-currency-immutability.test.mjs` (7): new school may choose; ordinary settings save unaffected; invoice locks it with a message naming both currencies; **the invoice stays payable**; an expense alone locks it; same-value write is a no-op; guard holds for an operator connection. |
| **Verification** | 7/7. Saboteur: dropping the trigger turns **4** tests red (3, 4, 5, 7); restoring returns 7/7. |
| **Status** | **VERIFIED** |

### S2-044 — S2-043 closed the UPDATE door, but a mixed-currency invoice could still be INSERTed

| Field | Content |
| --- | --- |
| **Issue ID** | S2-044 |
| **Severity** | **High** — nothing prevented a mixed-currency ledger; the resulting failure again blamed the amount |
| **Found by** | Following S2-043 through: the guard covered `UPDATE` on the setting. Did anything compare an invoice's currency to the school's? |
| **Measured** | School on TZS; an invoice inserted with `currency='USD'`, total 100.00 → accepted. Then a payment of exactly 100: **`22023: Payment exceeds the outstanding balance by 100.00`**. The stored invoice was `USD`; the payment path is `TZS`. |
| **Remediation** | `000067` — (a) `invoices_set_school_currency()`, `BEFORE INSERT OR UPDATE OF currency` on `invoices`, **forces** `new.currency := school_settings.currency` rather than raising; (b) `record_payment` is replaced with an identical body except that the unallocatable case is diagnosed: when nothing could be allocated and the student has outstanding invoices but none in the school's currency, it raises a currency-mismatch message with a hint, instead of the false over-payment message. |
| **Why forced, not refused, at the invoice** | Every existing INSERT site already passes the correct currency, so forcing changes nothing for them; and it **self-heals** a caller that passes a wrong literal instead of breaking a billing run. Idempotent, so backfills cannot drift. |
| **Preserved** | `invoices_guard` still forbids editing an issued invoice's currency (the new trigger runs first, on the value, not the edit). The plain over-payment message is preserved for genuine over-payments — test 5 pins it explicitly. `record_payment`'s signature (`RETURNS uuid`, both trailing params defaulted) is reproduced exactly; an earlier draft of mine got the return type wrong and PostgreSQL refused it with `cannot change return type of existing function`, which is why the body is now copied from `pg_get_functiondef` rather than retyped. |
| **Regression test** | `section2-invoice-currency-guard.test.mjs` (5). |
| **Verification** | 5/5. Saboteur: dropping the invoice trigger turns **all 5** red; restoring returns 5/5. |
| **Status** | **VERIFIED** |

### A mistake I made and reverted — recorded because it matters more than the fixes

My **first** version of S2-044 also added `guard_payment_currency_matches_school()`, refusing any
`payments` row whose currency differed from the school's. I wrote a test for it, it passed, and I was
pleased with it.

`npm run test:db` then went red on **eight** tests in `unmatched-payments.test.mjs`, the first being
*"Rejects payment with wrong currency"*, whose `createAllocatedPayment(invoiceA, 50000, "USD")` helper
started failing at the INSERT.

**The existing test was right and I was wrong.** `public.unmatched_payments.reason` includes
`'currency_mismatch'` — the schema explicitly intends a wrong-currency payment to be **recorded and
parked for review**. Refusing the INSERT would mean a charge that really arrived leaves no row at all,
which is precisely the S2-001/S2-015 defect this section exists to prevent. I had reproduced the very
class of bug I was auditing, in the name of fixing a related one.

The guard was removed from `000067` and from the database, and the test was replaced with one that pins
the **correct** rule: a differently denominated payment must still be recordable, must keep its real
currency, and must not be silently allocated. That is now test 3, and it is the most important test in
the file.

This is also why the run order matters. The full suite caught this immediately; a narrower "did my new
test pass?" check would have shipped it.

### Session 11 — gate results

| Gate | Result | Note |
| --- | --- | --- |
| typecheck / lint | **PASS** | |
| `npm test` | **PASS** | 251/251 |
| `npm run test:db` | **PASS** | **429/429** on a fresh, provisioned database |
| auth / storage / concurrency | **PASS** | 13/13, 9/9, 3/3 |
| `test:migrations` | **PASS** | 39 base + **72** upgrade, idempotent re-run |
| `test:migrations:populated` | **PASS** | |
| `check:rls` / `audit:rls` | **PASS** | |
| `auth:preflight` / `runtime:preflight` | **PASS** | `{"ok":true}` |
| `migrate` from empty | **PASS** | **111** migrations |
| Production / real provider | **NOT VERIFIED** | out of scope by instruction |

### S2-045 — a lost allowance race left a "queued" reminder in the history that never existed

| Field | Content |
| --- | --- |
| **Issue ID** | S2-045 |
| **Severity** | **Medium** — reminder history reports a message that was never sent, and the day's reminder is silently unretryable |
| **Found by** | Reading `run_reminder_generation`'s own comments against its code, after S2-042. The "belt and braces" comment describes a 54000 overtake; I asked what state that handler leaves behind. |
| **Original problem** | The reminder_log claim is taken **before** the message_outbox insert (deliberately — S2-018's ordering is what stops a concurrent run double-sending). When `guard_sms_limit()` then raises `54000`, the handler only increments `v_suppressed`; it never corrects the row it already claimed with `status = 'queued'`. |
| **Two harms** | (1) `reminder_log` says `queued` for a message that does not exist — and reminder history is what an operator reads to answer *"was this parent reminded?"*. (2) The dedup key is `school:invoice:stage:date`, and the claimed row keeps it, so every later run that day hits `ON CONFLICT DO NOTHING` and counts `skipped`; the reminder is never retried even after the allowance frees. |
| **Measured** | Allowance fully consumed, pre-check forced to report "available" so the real trigger raises — exactly the overtake the comment describes: `{"failed":0,"queued":0,"schools":1,"skipped":0,"suppressed":1}`; `reminder_log` = `[{status: queued, suppress_reason: null}]`; messages actually queued = **0**. |
| **Lineage** | The **S2-020 class**. S2-020 fixed the mirror case — a suppression that left *no* record — and has a test. This is the same lie in the other direction: a `queued` record naming no queued message. |
| **Remediation** | `000068`: only the `54000` handler changes. It still increments `v_suppressed`, and now deletes the claimed `queued` row and records a `suppressed` row with the same `:quota` dedup key the pre-check path uses — so both quota paths become indistinguishable in the history — which also releases the day's key so a later run can retry. |
| **Deliberately unchanged** | The claim still precedes the outbox insert (S2-018's anti-duplicate ordering). The pre-check suppression path is untouched. The `DELETE` is scoped to `status = 'queued'` and this exact dedup key, so a delivered reminder can never be deleted. |
| **Regression test** | `section2-reminder-generation.test.mjs` → "a lost allowance race leaves no false 'queued' reminder in the history (S2-045)". It saves and restores `_sms_quota_available`'s definition in `finally`, because an earlier draft leaked the stub and broke the suite's own later assertions — caught by running the whole file, not just the new test. |
| **Verification** | 11/11. Saboteur: re-applying `000065`'s body turns test 8 red and the other ten green; re-applying `000068` returns 11/11. |
| **Status** | **VERIFIED** |

### Areas probed this session with no defect found

| Area | What I checked | Outcome |
| --- | --- | --- |
| Quota / entitlements | `_plan_internal`, `_sms_quota_available`, `guard_student_limit`, `guard_sms_limit` for a school whose subscription points at a now-**deactivated** plan (FK holds, plan inactive, so the lookup resolves to nothing) | **No capacity leak.** `_sms_quota_available` returns **NULL** rather than true, and every guard that branches on it uses `if not <null>` → NULL → treated as false, so it **blocks**. `message_outbox` insert was refused `54000` and the student insert was refused `54000`. The school cannot onboard or send until its plan is fixed — restrictive, not permissive, so no exploit. Recorded rather than "fixed": a NULL-handling cleanup would change entitlement behaviour without evidence of harm, and **S2-044 taught me what happens when I add a guard beyond the evidence.** |
| Reconciliation queue | `claim_platform_orders_for_reconciliation` | Sound: `for update skip locked`, lease written as `now() + p_lease`, fair round-robin by `rn` |
| SMS claim | `claim_sms_outbox` | Sound: `for update skip locked`, claim token, revocation-aware fanout preserved |
| Money-exit functions | `refund_payment`, `reverse_payment`, `void_expense` | Sound: permission first, reason length enforced, provider reference required, `reverse_payment` is the single audited path |
| Row guards | `payments_guard`, `invoices_guard`, `expenses_guard` | Sound: DELETE refused, monetary columns immutable, one-way status transitions |
| Unmatched payments | all 13 CHECK constraints on `unmatched_payments` + `record_unmatched_payment` | Sound: `amount > 0`, currency format, reason domain, evidence provenance |
| Input validation | `record_payment` amount/method/reference/idempotency guards | Sound: positive, 2dp, method allow-list, key length, reference uniqueness |

### Session 11 — gate results (final)

| Gate | Result | Note |
| --- | --- | --- |
| typecheck / lint | **PASS** | |
| `npm test` | **PASS** | 251/251 |
| `npm run test:db` | **PASS** | **430/430** on a fresh, provisioned database |
| auth / storage / concurrency | **PASS** | 13/13, 9/9, 3/3 |
| `test:migrations` | **PASS** | 39 base + **73** upgrade, idempotent |
| `test:migrations:populated` | **PASS** | |
| `check:rls` / `audit:rls` | **PASS** | |
| `auth:preflight` / `runtime:preflight` | **PASS** | `{"ok":true}` |
| `migrate` from empty | **PASS** | **112** migrations |
| Production / real provider | **NOT VERIFIED** | out of scope by instruction |

### Session 11 — remote confirmation (PR #42)

Run `47523578303`, head `ae38cdd` — every check passed on CI's own cluster, not just mine:

| Check | Result | Time |
| --- | --- | --- |
| `Database and identity` | **pass** | 1m34s |
| `Production browser acceptance` | **pass** | 2m7s |
| `Quality` | **pass** | 46s |
| `Production build` | **pass** | 31s |
| `Security and repository policy` | **pass** | 37s |
| `Required checks` | **pass** | 4s |

The `Database and identity` job re-runs *fresh migration*, `test:migrations` (so `000066`–`000068` are
proven on the **upgrade** path as well as a clean apply), *populated and adversarial upgrade*, and the
full database suite on a cluster I did not prepare.

Production and real-provider acceptance remain `NOT VERIFIED`; S2-040 and `verify:neon-runtime` remain
`OWNER_ACTION_REQUIRED` / `BLOCKED_ENVIRONMENT`.

---

## Session 12 — 2026-12-05: worker boundary assertion (Cycle R13) + two CI failures

### S2-046 — `alter role` migrations race across a cluster; concurrent migrations fail intermittently

| Field | Content |
| --- | --- |
| **Issue ID** | S2-046 |
| **Severity** | **High** (CI reliability): any two migration runs against different databases of one cluster can fail with `tuple concurrently updated`. This is not test-only — it affects two `npm run migrate` invocations on separate databases of a shared cluster. |
| **Found by** | CI failed on the head `bd76f2d` with `Migration 20261203000069 failed: tuple concurrently updated`, while the same suite passed locally. Instead of re-running until green, I reproduced it. |
| **Root cause** | `tests/db/sms-dispatch-revocation-app.test.mjs` creates its own database (`shuledesk_sms_app_<uuid>`) and calls `runLocalMigrations` on it **in the same process**, concurrently with nothing else — but in CI the same cluster also hosts the main suite. `alter role`, `grant … to <role>` and their relatives write the **cluster-wide** `pg_authid` / `pg_shdepend` catalogs, not a per-database object. Two runs in different databases race on the same catalog row. |
| **It is pre-existing, not mine** | Reproduced between two **freshly created** databases with no changes of mine in play: `Migration 20261203000045_worker_least_privilege_lockdown.sql failed: tuple concurrently updated`. `000045` is an already-applied migration, so it must not be edited. CI had been passing on timing alone; `000069`'s extra catalog writes widened the window enough to hit reliably. |
| **Why the existing lock could not help** | `scripts/lib/migrate.mjs` already takes `pg_advisory_lock(727001)`, but an advisory lock lives in **one database's lock space** — two sessions in different databases can hold the same key simultaneously. Verified: adding a second in-database lock changed nothing (still failed). |
| **Remediation** | Take the advisory lock in the **maintenance database** (`postgres`) for the whole run, so every migration run in the cluster shares one lock space. Falls back to the previous behaviour when `postgres` is unreachable or not permitted. |
| **Verification** | Before: 2/2 concurrent runs failed. After: **4/4 completed**. Full suite unaffected: `test:db` **438/438**, `test:migrations` 39 + 74, 113 migrations from empty. |
| **Also** | `000069` no longer re-issues `alter role … noinherit` — it was a no-op (all three roles are already NOINHERIT, set and verified by `000045`, re-asserted by `000063`) and re-issuing it only widened the race. The invariant is asserted by reading `pg_roles`, which takes no lock. |
| **Status** | **VERIFIED** (and confirmed by CI: `Database and identity` passes on `fca6d08`) |

### S2-047 — the Vercel deployment failure is NOT a code defect (and not mine)

| Field | Content |
| --- | --- |
| **Issue ID** | S2-047 |
| **Severity** | Informational for the repo; a **hosting-side** failure that gates the PR check |
| **Claim tested** | "Vercel began failing because of this session's changes." |
| **Evidence against** | `4b4632c` — the **merge commit of PR #41**, which contains none of Session 11/12's work — has Vercel `failure`. Its parent `716609c` has Vercel `success`. **`git diff 716609c 4b4632c` is empty**: the merge commit's tree is byte-identical to a commit Vercel deployed successfully. `4b4632c` is also `master`'s current tip, so the *production* deployment currently fails on a tree that previously deployed fine. |
| **Additional signal** | Vercel emitted **two** statuses on `4b4632c`: one `success` and one `failure`. Our PRs produce a single status. So the failing entry is a different deployment (consistent with a production deploy), not the PR preview. |
| **What I cannot see** | The build log. `npx vercel inspect <dpl> --logs` requires an authenticated Vercel CLI token, which this environment does not have, and I will not request credentials. |
| **Conclusion** | This is **not** a repository defect and **not** attributable to any change on this branch. It is most consistent with a project-configuration or Vercel-side condition (e.g. the production alias/environment on `mike-fef9`, a plan or build-minute limit), because an identical tree passes and fails. Classified **OWNER_ACTION_REQUIRED**: the owner needs to inspect `dpl_C8a1add7YJvA1CGicaXwP6ds674S` (and `dpl_7GL9YAZjLTwJWdghYN3PYVtM6zW2`) with the Vercel CLI. |
| **Why it matters for Section 1** | R11's §1.4 blocker was "Vercel production deployment of `master` failing" and I reported it RESOLVED based on happy-path statuses. **That was too quick, and I am correcting it**: the production deployment of `master` is *still* failing. See R13 §7. |

---

## Session 12 (cont.) — 2026-12-05: Section 2 deep hunt

### S2-049 — any holder of `finance.record_payment` could make money disappear

| Field | Content |
| --- | --- |
| **Issue ID** | S2-049 |
| **Severity** | **High** — a reported payment can be recorded as `confirmed` while crediting nothing, with no trace of the remainder. |
| **Area** | B/E: money integrity — the boundary between S2-001 (a real charge must never vanish) and S2-015 (partial credit). |
| **Found by** | Asking which SECURITY DEFINER functions carry a capability parameter on the *public* surface. 183 definers exist; the sweep with a "tenant argument and no membership guard" filter returned 9, all of which had real guards (recorded below). The cap was found by following S2-015's own fix. |

**The defect.** S2-015 added `p_allocate_cap` to `record_payment()` so a verified gateway charge larger than the invoice could be credited partially. As a **tenth argument with a DEFAULT** it stayed caller-reachable: `authenticated` holds EXECUTE, and omitting the argument (what the app does — `src/app/(app)/finance/actions.ts` passes nine) and supplying it are the same function.

Measured as the school's **own owner** — an ordinary staff member, not an attacker — invoice 100000 TZS:

```
record_payment(amount=1000, p_allocate_cap=0)
  payment recorded : 1000.00  status: confirmed
  allocations      : []                        <- nothing credited
  unmatched rows   : 0                         <- nothing explaining the gap
  invoice balance  : 100000.00 (unchanged)
```

`cap=-5` behaved identically; the argument was never validated. The "no money is created or lost" promise in the S2-015 comment — *"the caller puts the remainder in unmatched_payments"* — was **a comment, not a constraint**: that body never references `unmatched_payments`.

**Why not the obvious fixes.** Each was measured and rejected:

| Candidate | Why it fails |
| --- | --- |
| Refuse a non-null cap from `authenticated` | Every function here is SECURITY DEFINER owned by `postgres`, so `current_user` is `postgres` on **both** the trusted settlement path and a web caller (measured). No runtime signal distinguishes them. |
| Auto-record the remainder inside the primitive | **Double counts.** `settle_verified_gateway_order` already records `verified_amount - v_remaining` before calling in. `record_unmatched_payment` upserts on `(domain, order_id)` and raises `'Expected evidence conflicts with existing order'` on a differing amount. `payments` has no `order_id`, so the primitive cannot tell the two callers apart. |
| A 9-argument wrapper overload | Ambiguous: with a DEFAULT on the tenth argument, `select f(...9 args)` returns **"function is not unique"** (measured). |

**The fix (`000070`).** Remove the cap from the caller-reachable surface. The body is kept byte-for-byte, renamed `public._record_payment_capped`, and reached only from `public.sync_gateway_order` — the one path that has verified a provider charge against an order **and** already parked the remainder. A new nine-argument `record_payment` delegates with a null cap. The migration asserts the end state and fails closed.

**A mistake I made inside this fix.** My first version renamed the body and added the wrapper but did not `DROP` the ten-argument function. Renaming creates a **new** function; it does not move the old one. The probe still recorded 1000 with zero allocations and the migration looked successful. I only caught it because I re-ran the *original* probe instead of trusting the new wrapper test — so the migration now drops the overload and asserts `to_regprocedure(...) is null`, not merely that the privilege is absent.

**A second mistake.** `CREATE FUNCTION` grants EXECUTE to **PUBLIC** by default, so recreating the nine-argument form re-opened it to `anon` and failed three Section 1 invariants (`R10-01`, no-anon-definer, no-PUBLIC-grant). Fixed with an explicit `revoke all ... from public` before the `grant to authenticated`.

**Verification.** New suite `tests/db/section2-payment-allocation-cap.test.mjs` → **8/8**. Saboteur (restoring the 10-arg overload + grant) → **6 of 8 red**, including "the real defect is gone". `test:db` **446/446** on a fresh build; `test:migrations` 39 + 75; **114** migrations from empty; settlement partial-credit path unchanged (`section2-money-integrity` 22/22: absorbs 60000, parks 40000).

**Status** — **VERIFIED**

### Probed this session, no defect found

| Probe | What I checked | Outcome |
| --- | --- | --- |
| Cross-tenant definer sweep | 113 `authenticated`-executable definers taking `p_school`/`p_invoice`/`p_payment`/`p_student`; 9 had no literal guard, all nine resolve membership another way — `platform_*` call `platform_assert_admin()`, `can_view_invoice`/`can_view_payment`/`portal_can_view_published_exam` delegate to `is_guardian_of`/`is_own_student`/`has_permission`, which each require `is_school_member`. **No cross-tenant read.** | **No defect** |
| `anon` reachability | `anon` can execute **0** SECURITY DEFINER functions; `proacl IS NULL` count **0**. | **No defect** |
| `adjust_invoice` | `p_kind` is unvalidated in the body, but CHECK constraints pin it to `discount`/`waiver`/`penalty`/`correction` and `financial_adjustments_check` ties `discount`/`waiver`→`decrease`, `penalty`→`increase`. `invoice_balances` sums by `direction`, so no money is created. Waiver also requires `finance.approve_refund`. | **No defect** |
| `record_payment` locking | Locks the student's issued invoices `for update` **before** reading `invoice_balances`, plus an advisory lock per `(school, idempotency_key)`. Concurrent double-spend of one balance is closed. | **No defect** |
| Cap up to the balance | `p_allocate_cap` above the balance is harmless — allocation is `least(balance, remaining)`. Only *less* than the amount is dangerous, which is S2-049. | **No defect** |

### S2-050 — the cap is still caller-settable through `sync_gateway_order` (found, NOT fixed)

| Field | Content |
| --- | --- |
| **Issue ID** | S2-050 |
| **Severity** | **Medium** — narrower than S2-049 but the same primitive. |
| **Evidence** | `sync_gateway_order(uuid,text,text,text,text,numeric,text,text,numeric)` is EXECUTE-granted to `authenticated` and takes `p_allocate_cap` (default null). After `000070` the web surface can still pass a small cap through *this* function. |
| **Why I did not widen the fix** | The settlement route needs this signature, and the risk is bounded by the same reasoning as S2-049 only *if* an order exists. Closing it needs its own measurement of who calls `sync_gateway_order` with a cap (the settlement route passes `v_remaining`; nothing else appeared to), plus a decision about whether the provider-callback path may hold the cap. **S2-044 is the lesson**: do not ship a guard beyond the evidence. Recorded with the measurement, fix next cycle. |
| **Status** | **OPEN** |

---

## Session 13 — 2026-12-05: the worker REVOKE block, and a correction to S2-050

### S2-051 — the proposed worker REVOKE/NOINHERIT block is not a no-op: it breaks all three crons

| Field | Content |
| --- | --- |
| **Issue ID** | S2-051 |
| **Severity** | **High** — applying it stops SMS dispatch (02:45), fee reminders (02:30) and platform sync (01:00). |
| **Context** | A Neon staging run of `runtime-role-contract.test.mjs` passed 5/5. The follow-up request was a migration applying "the missing strict REVOKE and NOINHERIT commands" for the three worker roles. |
| **What I had claimed before** | That this block was a **no-op** (R13, and the PR #42 body). **That was wrong, and this session corrects it.** The earlier measurement was taken on a database that my own probe had already altered: an earlier script ran the revokes **without a transaction** and committed them, so the "before" state of every later measurement was already the broken state. |
| **Correct measurement** | Clean 114-migration build, `begin` … `rollback`, statement by statement with a snapshot after each: |

```
sms_service          revoke claim_sms_outbox(integer)   ->  68 -> 67 functions   *** CHANGED ***
maintenance_service  revoke run_reminder_generation()   ->  81 -> 80 functions   *** CHANGED ***
settlement_service   revoke cleanup_settlement_tokens() ->  75 -> 74 functions   *** CHANGED ***

revoke select on public.students        (x3)  -> no change   (never held)
revoke select on better_auth."user"     (x3)  -> no change   (never held)
alter role ... noinherit                (x3)  -> no change   (already NOINHERIT)
```

| Role | Entry point it legitimately holds | Cron that dies |
| --- | --- | --- |
| `sms_service` | `claim_sms_outbox(integer)` | `/api/cron/sms` -> `dispatchSmsOutbox` |
| `maintenance_service` | `run_reminder_generation()` | `/api/cron/reminders` |
| `settlement_service` | `cleanup_settlement_tokens()` | `/api/cron/platform-sync` |

**Why the revokes are wrong here.** These roles are `NOLOGIN` service accounts reached only through `withWorkerRole()`/`withSettlementRole()`, which do `set local role <worker>`. Each cron body calls exactly **one** SECURITY DEFINER entry point; that function does the rest as its owner. So the entry point grant *is* the least privilege — and each worker holds **no** direct table privilege in `public` at all, which the same measurement confirms.

**The defect this exposes in my own work.** `assert_worker_service_boundaries()` (from R13, merged) checked only that no worker held *another* service's entry point. Closing every cross-service edge is perfectly compatible with closing the service edges too — and I had written the assertion so it could never notice. A "hardening" that passes every check and stops three crons at 2am is exactly the failure mode this section exists to prevent.

**Fix (`000069`, amended).** The assertion now also requires each worker to **hold** its own entry point, naming the cron that would fail:

```
42501: Worker service boundaries are open: maintenance_service cannot execute its own
       entry point run_reminder_generation() (/api/cron/reminders would fail)
```

New suite `tests/db/section1-worker-cron-entry-points.test.mjs` → **4/4**, including a test that applies the three revokes in a transaction and asserts **all three** crons break, so the block cannot be re-proposed by someone reading only the ACLs.

**Status** — **VERIFIED** (the block is refused, and the refusal is now executable)

### S2-050 — NOT A DEFECT. Correcting my own ledger entry.

| Field | Content |
| --- | --- |
| **Previously recorded** | Medium: "the cap is still caller-settable through `sync_gateway_order`… EXECUTE-granted to `authenticated`". |
| **How I got it wrong** | I inferred the grant from the fact that the *route* calls the function, and never measured `has_function_privilege`. That is the same mistake as trusting a comment over a constraint. |
| **Measured** | `sync_gateway_order` explicit grantees: **`postgres` only**. `has_function_privilege('authenticated', …)` = **false**, `('anon', …)` = **false**. An `authenticated` call is refused `42501 permission denied for function sync_gateway_order`. |
| **Why the chain is sound anyway** | `settle_verified_gateway_order(p_token text)` is the only caller-reachable form, and takes **only a token**. It computes the absorbable cap internally from `invoice_balances` and passes it inward. A caller has no way to express a cap. After S2-049 removed the tenth argument from `record_payment`, no application-reachable route to a caller-chosen cap remains. |
| **Evidence now permanent** | `tests/db/section2-settlement-cap-boundary.test.mjs` → **5/5**: the grant is false for both application roles; a school owner attempting the capped call gets `42501`; the token path must never grow a cap parameter; and a **positive control** proving AzamPay partial payment still absorbs 60000 / parks 40000. |
| **Status** | **NOT_A_DEFECT_WITH_EVIDENCE** (was OPEN) |

### On the Neon row

The staging run (5/5) is real progress and is appreciated, but it is **not** the attestation §1.3 asks for, and I have not recorded the row as MET. That row requires the output of `npm run verify:neon-runtime`, which refuses a non-`*.neon.tech` endpoint and will not emit `verified` without `DATABASE_TARGET_FINGERPRINT`. The reason is not bureaucracy: the checks it performs are the *hosting-level* ones a test suite cannot observe — actual role ownership in Neon, Neon's default-privilege behaviour, per-branch pooling, and that the runtime login holds **0** implicit table grants. A test transcript and a migration are both worth having; neither answers that question. The row stays **NOT MET** until the JSON is attached, and marking it MET on a transcript would make every other status in this ledger unfalsifiable.

---

## Session 13 (cont.) — the Neon evidence runbook

### Tooling added for §1.3

The row has been open across several cycles because it needs an operator-run artifact and
credentials that must not pass through an agent. What was missing was not the verifier — it
was a *procedure*. Added:

| File | Purpose |
| --- | --- |
| `docs/audit-loop/NEON-RUNTIME-EVIDENCE-RUNBOOK.md` | The five steps, the exact environment variables, how to read the JSON, every exit code, and the nine common findings with their fixes. |
| `scripts/print-db-fingerprint.mts` | Produces `DATABASE_TARGET_FINGERPRINT` with the **same** derivation the verifier compares against, so an operator cannot hand-roll a hash that fails as `target_expected_mismatch`. Exposed as `npm run db:fingerprint`. |
| `tests/unit/database-target-fingerprint.test.mjs` | **5/5**. Pins the helper to `checkDatabaseTargets` (a fingerprint we emit must satisfy it as `verified`), pins pooled/direct equivalence, branch/database separation, that the digest leaks no secret, and that an invalid target is rejected rather than hashed. |

**Why the helper earned a test.** If the helper and the verifier drift, the operator sees
`target_expected_mismatch` and reasonably concludes the hosted database is misconfigured —
when the tooling is at fault. That misdiagnosis costs a round trip against a live branch and
erodes trust in the evidence itself.

**Verified end to end on the lab** (lab switch on, since this is not Neon):

```
npm run db:fingerprint '<url>'   -> 3f5a6201…7c1dea
verify:neon-runtime              -> exit 2, status "lab_only_not_neon"
                                    targetFingerprintVerified: true
                                    implicitTableGrants: 0
                                    rlsTables 93 / rlsEnabled 93
                                    tenantTablesOwnedByLogin: 0
                                    migrationsApplied: 114
```

Failure modes reproduced rather than assumed: a non-Neon host without the switch gives
`unverified` / `not_a_hosted_neon_endpoint` / exit 2; the switch gives `lab_only_not_neon`
and can never print `verified`.

**Status of the row: still NOT MET.** The procedure now exists; the artifact does not. Nothing
in this session can stand in for it.

### Session 13 gate results

| Gate | Result |
| --- | --- |
| `test:db` | **455/455** on a fresh, provisioned 114-migration build |
| `npm test` | **256/256** (incl. the 5 new fingerprint tests) |
| `test:migrations` | 39 base + 75 upgrade, idempotent |
| typecheck / lint | PASS |
| auth / storage / concurrency | 13/13, 9/9, 3/3 |
| `check:rls` / `audit:rls` / `test:migrations:populated` | PASS |
| `auth:preflight` | PASS |
| `runtime:preflight` (as the runtime login) | `{"ok":true,"loginVerified":true}` |
| Production / real provider | **NOT VERIFIED** |

---

## Session 14 — 2026-12-05: Neon row MET, and the verifier had a hole

### S2-052 — the Neon verifier could report a false all-clear

| Field | Content |
| --- | --- |
| **Issue ID** | S2-052 |
| **Severity** | **High (instrument)** — Section 1 is closed on this script's verdict. |
| **Found by** | Reading the attached artifact rather than accepting it. It contained `"privilegedFunctionsWithAppExecute": ["public.settle_verified_gateway_order(text)"]`, which the code's own filter should have excluded. |
| **Half (a)** | `verify-neon-runtime-acl.mts:157` computed `tenantCallable`, printed it as a field, and **nothing ever read it** — no `fail()` took it as input. A granted worker entry point still produced `"status": "verified"`, `findings: []`. |
| **Half (b)** | The exclusion was `String(signature).startsWith("settle_verified_gateway_order")` on `oid::regprocedure::text`, which is schema-qualified only when `public` is absent from `search_path`. Measured: default → `settle_verified_gateway_order(text)` (excluded); `search_path='$user'` → `public.settle_verified_gateway_order(text)` (**not** excluded). |
| **Fix** | `scripts/lib/privileged-function-acl.mts`: match on `proname` (search_path independent) and turn every unexpected app-executable privileged function into a finding via the existing `fail()` path, so the verdict becomes `violation` and exit code 1. The report now also emits `privilegedFunctionsUnexpected`. |
| **Verification** | `tests/unit/neon-verifier-privileged-functions.test.mjs` **7/7**. End to end: clean DB → no finding; after `grant execute on function public.run_reminder_generation() to authenticated` → `{"code":"privileged_function_app_executable","detail":"run_reminder_generation"}`. |
| **Status** | **VERIFIED** |

### The Neon row — MET

Artifact accepted after checking its key set and order against what the script emits (all 17
keys, in order), `migrationsApplied: 114` against `master` (114), `rlsEnabled == rlsTables`
(93), `implicitTableGrants: 0`, `tenantTablesOwnedByLogin: 0`, and the role shape. Fingerprint
`02788e5f…2af20`.

**The caveat, stated rather than buried.** The artifact came from the **pre-fix** verifier, and
its own contents prove its `search_path` omitted `public` — so half (a) was live during that
run. It cannot by itself prove no privileged worker function was app-executable. It does not
have to: the printed list was the *complete* app-executable set, and it contains only
`settle_verified_gateway_order`. Any of the seven worker entry points would have appeared in
that same array. Re-running the fixed instrument adds `privilegedFunctionsUnexpected: []` and
costs one connection; recommended, not made a condition, because the evidence already answers it.

### R14 — zero new application findings

`anon` → 0 definers · PUBLIC-executable functions 0 · RLS 93/93 tenant tables · worker edges
closed · each worker keeps its own cron entry point · 9-arg `record_payment` usable ·
settlement partial-credit intact.

**A mistake in my own method, recorded:** my first probe reported "RLS missing on 1 of 94
tables". It counted every `relkind='r'` relation rather than tenant tables; the one flagged was
`schema_migrations`, the operator ledger, which correctly has no RLS and grants SELECT to no
application role (`42501` on direct read). I verified the privileges before moving on rather
than suppressing the number or "fixing" a non-defect.

### Section 1 — CLOSED

All five exit conditions MET (browser E2E only in CI, as recorded). Full record:
`docs/audit-loop/SECTION-1-CYCLE-R14-FORMAL-CLOSING-CYCLE.md`.

Closing Section 1 means: no known Critical/High tenant-boundary defect in the audited code,
with the mechanisms that could hide one either tested or asserted at migration time. It does
**not** mean the code is free of all bugs. Still outside this section's evidence and tracked
separately: **production credentials and a real payment provider have never been exercised**
(every AzamPay path ran against a provider double — `NOT VERIFIED`); browser E2E was not run in
this sandbox; and **Section 2 continues**.

### Session 14 gate results

| Gate | Result |
| --- | --- |
| `test:db` | **455/455** on a fresh, provisioned 114-migration build |
| `npm test` | **263/263** |
| `test:migrations` | 39 base + 75 upgrade |
| typecheck / lint / build | PASS |
| auth / storage / concurrency | 13/13, 9/9, 3/3 |
| `check:rls` / `audit:rls` / `test:migrations:populated` | PASS |
| `auth:preflight` / `runtime:preflight` | PASS / `{"ok":true}` |
| Vercel (master `3dde8cd`, `0abb87d`, `7b11b4d`) | success, success, success |
| Real provider / production credentials | **NOT VERIFIED** |

---

## Session 15 — 2026-12-05: the refund button recorded refunds as internal reversals

### S2-053 — a refund was recorded without provider proof, and the gateway order stayed `paid`

| Field | Content |
| --- | --- |
| **Issue ID** | S2-053 |
| **Severity** | **High** — money leaves the school and the books still show it received; the refund is unreconcilable against the provider statement. |
| **Area** | B/E: online payments, refunds, reconciliation. |
| **Found by** | Asking who calls which reversal path. Two entry points existed and the UI used the lenient one. |

**The two paths, before this session:**

| Function | Provider reference | Closes gateway orders | Audits |
| --- | --- | --- | --- |
| `refund_payment(school, payment, provider_reference, reason)` | **required** | moves to `refunded` | yes |
| `reverse_payment(school, payment, kind, reason)` | none — no parameter | **no** | no |

The UI's only refund control (`src/app/(app)/finance/payments/[id]/page.tsx`) asks for a `kind` of `reversal` or `refund` plus a reason, and calls the **lenient** one. There is no field for a provider reference because that function had no parameter for one.

Measured on a parent's real online payment (50000 settled through AzamPay), then the refund form:

```
after the 'refund':  order status = paid        <- the money went back to the parent
                     close_reason = null
                     payment_reversals.kind = refund
                     provider refund reference stored = NO (free text only)
                     orders in 'refunded' state = 0
```

**Two harms, from opposite sides of the desk:**

- **With the parent:** the refund exists nowhere the provider can be reconciled against. `refund_payment` exists precisely to keep that reference.
- **Against the school:** a payment whose money was genuinely returned stays attached to a `paid` order. `settle_verified_gateway_order` treats a `refunded` order as terminal and refuses to credit it again (S2-007), writing `rejected_after_refund`. **That guard could never fire here, because the order never left `paid`.** A defect that makes another guard unreachable is easy to miss in either review direction.

**Fix (`000071`) — the guard goes in the primitive, for the same reason as S2-049.** Fixing the form alone would leave the state reachable by any future caller. `reverse_payment` now takes `p_provider_reference` and **requires** it when `p_kind = 'refund'`; it closes the settled gateway orders and audits the reference exactly as `refund_payment` did. The unguarded three-argument overload is dropped, and the migration fails closed if it survives or if the function becomes PUBLIC-executable.

**A `reversal` still needs no reference** — an entry made in error moves no money. Demanding one there would push operators to label real refunds as reversals, which is the defect itself.

**One implementation.** `refund_payment` now delegates to `reverse_payment`, passing the reference through. Before, it stitched the reference into the reason string (`"… [provider refund: X]"`) because the delegate had nowhere else to put it. Collapsing them also fixes the drift that caused this.

**App wiring.** The form gained the provider-reference field (EN + SW), and `reversePaymentAction` requires it for `kind = 'refund'` so the operator gets a field error rather than a database `22023` they cannot act on.

**Verification.** New suite `tests/db/section2-refund-provenance.test.mjs` → **6/6**, including a test that the S2-007 revival guard is now *reachable* (which it was not before). Saboteur: restoring the unguarded three-argument function turns **3 of 6** red. `test:db` **461/461** on a fresh 115-migration build.

### A mistake I made inside this fix

My first version added the guard but left `refund_payment` calling the four-argument `reverse_payment` that the same migration dropped. **Six existing tests failed** — including S2-007, S2-010 and S2-031 — because `refund_payment` broke internally, not because those behaviours regressed. I had checked that the new guard refused the bad case and had not re-run the suite that proves the *good* cases still work. Fixed by rewiring the delegation and extending the migration; the full suite then passed 461/461.

This is the value of the existing tests: they caught me changing a signature in a way that looked additive.

### Also probed this session, no defect found

| Probe | Outcome |
| --- | --- |
| `payments_guard` | Every business column frozen; status may only move to `reversed`; DELETE refused. Period-shifting or amount-editing a confirmed payment is impossible. |
| `expenses_guard` / `void_expense` | Amount, currency, date, vendor frozen; DELETE refused; only `recorded → voided`, audited. An inflated expense cannot be silently edited later. |
| `finance_immutable()` on `payment_allocations`, `receipts`, `payment_reversals` | All UPDATE/DELETE blocked on the money ledger. |
| Double refund | `for update` + `status = 'reversed'` check; a second refund of the same payment raises. |
| Over-refund / partial refund | Impossible by construction: the reversal amount is derived from the payment, never supplied. Refund *amount* is always the full payment. |
| Voiding a paid invoice | Refused: *"The invoice has payment history. Reverse or adjust it instead of voiding."* (checked across reversed/refunded allocations too) |
| Idempotency replay | Advisory lock per `(school, key)`; replay with a different student/amount/invoice is rejected rather than returning the old payment. |
| Receipt numbering | Atomic `update … returning` on `school_settings.next_receipt_seq`; unique per school. |
| Duplicate provider transaction | A replayed transid collides on the payment's `(school, method, reference)` uniqueness, because `sync_gateway_order` uses the transid as the reference. Blocked. |
| Gateway order amount | Bounded by the live outstanding balance at creation. |
| `gwo:` key forgery | `payments_gateway_provenance_only` requires a **consumed** settlement token matching order, amount and currency, and `issue_settlement_token` is not executable by `authenticated`. |
| `public_token` | Display-only. No settlement function accepts it; `settle_verified_gateway_order` takes the 256-bit internal token, single-use, expiring, unreadable to `authenticated`. |

### Session 15 gates

| Gate | Result |
| --- | --- |
| `test:db` | **461/461** on a fresh, provisioned **115**-migration build |
| `npm test` | **263/263** |
| `test:migrations` | PASS, idempotent |
| `test:migrations:populated` | PASS |
| typecheck / lint | PASS |
| auth / storage / concurrency | PASS |
| `check:rls` / `audit:rls` | PASS |
| `auth:preflight` / `runtime:preflight` | PASS / `{"ok":true}` |
| Production / real provider | **NOT VERIFIED** |

---

## Session 16 — S2-054: money could be dated into the future, so the period was chosen by whoever typed it

**Severity: High. Status: fixed, verified, in PR #47 (9/9 checks green). Migration `20261203000072_money_cannot_be_dated_future.sql`.**

### The question this session started from

The lead carried over from Session 15 was "`fee_structures` / `fee_items` have only audit triggers" —
the theory being that editing a fee structure could retroactively move invoices already issued.
**That theory is closed as sound.** `_invoice_engine` snapshots each line at issue time:
`compute_fee_lines()` is resolved once inside the loop and the result is written to **three**
tables — `invoice_items` (the printable lines), `invoice_fee_snapshots` (original / discount /
scholarship / net, per `fee_item_id`) and `fee_item_charges` (the billing ledger). `invoice_balances`
reads only `invoices` + `financial_adjustments` + `payment_allocations`; it never touches
`fee_structures`, `fee_items`, `discount_rules` or `late_fee_rules`. Editing a structure changes
the *next* run, not an issued invoice. The duplicate-run backstop is real too:
`fee_item_charges` is keyed `(school_id, fee_item_id, student_id, period_key)`.

Late fees are the one intentionally live value, and `_apply_late_fees` is idempotent per period.

### How the defect was found

After the fee-structure lead closed, the sweep moved to the direction the user named first:
**"shifting payment periods"**. `_record_payment_capped` wrote
`coalesce(p_received_on, current_date)` with **no bound on `p_received_on`**;
`expenses.incurred_on` had none either. There is no period-close table anywhere in the schema
(`relname ~ 'period|close|lock|deposit|reconcil'` → empty), so **the date is the only period
control that exists**, and both finance reports are built directly on it:

```
payments/today : sum(amount) where received_on = today
payments/month : sum(amount) where date_trunc('month', received_on) = …
expenses/month : sum(amount) where date_trunc('month', incurred_on) = …
```

### Reproduced, both roles

```
school today: 2026-12-05
ACCEPTED  future +1 day      2026-12-06  ->  period cash report: 0        invoice says paid: 900000
ACCEPTED  future +1 year     2027-12-31  ->  period cash report: 0        invoice says paid: 900000
ACCEPTED  future +10 years   2036-01-01  ->  period cash report: 0        invoice says paid: 900000
ACCEPTED  before school      2019-01-01  ->  period cash report: 900000   invoice says paid: 900000
ACCEPTED  expense incurred_on 2036-01-01 / 2019-01-01
```

A cashier takes 900,000 in cash, books it for next year, and **this month's report says nothing
was taken while the parent's receipt and the child's balance say the fees are paid in full.**
One-sided: the school loses the money and the ledger looks correct. The mirror trick hides an
expense in a later month or resurrects it in a closed one.

It is not the UI's fault — `finance/actions.ts` already refined `v <= todayMax()` and the date
picker has `max={today}`. The hole was reachable by any server-side caller, and `todayMax()` itself
was a constant that added a flat **14 hours** and took the UTC date (correct only for UTC+14).

### The fix

Two triggers (`payments.received_on`, `expenses.incurred_on`) refuse a date in the future and a
date before the school's accounting begins, evaluated in the school's own timezone (same principle
as S2-026). The RPC raises its own `22023` first, so the UI maps it to a field error instead of a
constraint message. `todayMax()` is replaced by `todayIn(ctx.settings.timezone)` — the same helper
the pages already use.

**Lower bound = the school's earliest academic year, not `schools.created_at`.** My first version
keyed on `created_at`, which produced a false positive I caught myself: a school that joins in
December could not backfill the fees it collected since January. Anchored to the academic year,
`2026-01-15` is accepted for a school created today — and the test asserts exactly that.

`payments` is **SELECT-only** for `authenticated`, so the RPC really is the only door today; the
trigger is there because a future write path must not silently reopen the hole, and the suite
asserts *both* facts so granting INSERT later is a test failure, not a silent hole.

### A mistake I made inside this fix

The fallback branch of the trigger read `s.timezone` from **`public.schools`**, which has no such
column. It looked fine because `school_settings` is created with every school — it only fired for a
school with no settings row, which the adversarial-upgrade fixture seeds. `test:migrations:populated`
caught it: `forge probe error: 42703 column s.timezone does not exist`. Fixed by selecting from
`schools left join school_settings` and defaulting the timezone.

### Verification

| Gate | Result |
| --- | --- |
| `tests/db/section2-money-date-bounds.test.mjs` | **8/8** |
| Saboteur (drop triggers + restore unguarded RPC) | **6 of 8 red**; the 2 "must still work" controls stay green |
| `test:db` | **469/469** on a fresh, provisioned **116**-migration build (baseline 461, +8) |
| `npm test` | **263/263** |
| `test:migrations` / `test:migrations:populated` | PASS / PASS (2 scenarios, 13 row classes, 8 invariants) |
| typecheck / lint | PASS |
| auth / storage / concurrency | PASS |
| `check:rls` / `audit:rls` | PASS |
| `auth:preflight` / `runtime:preflight` | PASS / `{"ok":true}` |

### Also probed this session, no defect found

| Probe | Outcome |
| --- | --- |
| Global invariant under adversarial sequences | `received == credited + parked` and `billed + fees − disc − credited == owed` held across partial payment, over-payment refusal, penalty, waiver, refund + re-pay, gateway partial settlement, expense void. 9/9. |
| `adjust_invoice` ceilings | Waiver needs `finance.approve_refund` (not `manage_fees`); penalty capped by **principal**, not the running balance (so penalties cannot raise their own ceiling); same-reason-same-day penalty rejected; reason ≥ 5 chars. |
| `void_invoice` on touched money | Refused on **any** allocation history, including reversed/refunded allocations; also refuses with an installment plan. |
| Double refund / refund twice | `for update` + `status = 'reversed'`; reversal amount is derived from the payment, never supplied. |
| Expense attribution | `expenses_insert` policy pins `recorded_by = auth.uid()`; `authenticated` holds **no** UPDATE on `expenses`; DELETE refused by `expenses_guard`. Blaming a colleague is impossible. |
| Receipt forgery | `receipts` = SELECT only, `finance_immutable()`, `UNIQUE(payment_id)`, `UNIQUE(school_id, receipt_number)`. |
| Audit trail | `audit_logs` = SELECT only, UPDATE/DELETE trigger-refused; `write_audit` is **not** executable by `authenticated`, so rows cannot be forged — only the triggers write. |
| Ledger privileges (28 tables) | Every ledger table is **SELECT-only** for `authenticated`; the guards hold by privilege *and* by trigger. |
| Composite tenant FKs | `(school_id, student_id)` / `(school_id, invoice_id)` on `payments`, `invoices`, `payment_allocations`, `financial_adjustments`, `expenses` — cross-school mixing is structurally impossible. |
| Platform invoice writes | `platform_subscription_invoices` writable only by `is_platform_admin()`; a school admin cannot forgive what it owes the platform. |
| `invoice_balances` / `_installment_rows` | Pure ledger arithmetic; installment cents split leaves a remainder of 0 by construction. |

### Known remaining gaps (not fixed, deliberately)

- **No period close.** A correction can still be booked for a *past* period inside the academic
  year. Bounding the future removes the "hide it this month" move; a true close (reporting-period
  locks) is a feature, not a silent repair.
- **Stale academic year.** The lower bound uses the *earliest* academic year, so an expired year
  still permits backdating within it.
- **`timezone` accepts any UTC offset (not UTC+14).** `school_settings.timezone` is updatable by
  `settings.manage` and used to decide "today". Bounding it to `±12:00` would still permit a
  one-day window near UTC midnight; today no shipped UI edit path exists and every page derives
  dates through `todayIn(school tz)`, so this is recorded rather than changed.
- **Real provider / production behaviour: NOT VERIFIED.**

---

## Session 17 — S2-055: backdated money rewrote a reported month in silence

**Severity: High. Status: fixed, verified. Migrations `…000073` (payments), `…000074` (expenses), plus a hardening of `…000072`.**

### Where the audit went

The user asked for two things: ways to **bypass the S2-054 date triggers**, and ways to exploit
the **lack of Period Close**.

### 1. Can the date triggers be bypassed?

| Vector tried | Result |
| --- | --- |
| Writing `payments` directly as `authenticated` | Impossible — `payments` is **SELECT-only**; the RPC is the only door. Pinned by a test. |
| A **SECURITY DEFINER** function inserting on the caller's behalf | Refused (`22023`). This is the shape of the platform's own write paths, so it was tested explicitly. |
| The guard being `SECURITY DEFINER` itself | **Hardened.** Under a definer guard, `current_user` becomes the owner and the "is the writer the app role" test depends on the *owner's* memberships. Today the owner is `postgres` (a member of every role), so it still enforced — a latent hazard, not a live bypass. Changed to `SECURITY INVOKER` and pinned by an assertion on `prosecdef`. |
| Dropping/altering the trigger | Requires owner DDL; not reachable by `authenticated`. |

### 2. Exploiting the missing Period Close

S2-054 stopped money being dated **forward**. Going **backward** was still open, and worse:

```
record_payment(..., p_received_on => '2026-03-15', 900000, 'cash')  -> ACCEPTED
March 2026 report                                                    -> 900000
today's cash report                                                  -> 0
audit row: action='insert', metadata={}          <- nothing says it was backdated
```

The school's March report silently differs from the March report it already issued, and the
only evidence is the row's `created_at` — not the report that changed.

Also measured, about the school-controlled clock: a school may set its own `timezone`, and the
**maximum** reachable drift of "today" is **+1 day** (`Pacific/Kiritimati`, UTC+14 against a UTC
server). So the timezone is not a way to bury money — it can only move it by a day, and the
owner-only RPC is the one that computes it. Recorded, not changed: it is inherent to deriving
"today" per school.

### The fix — disclosure, not blockage

Money dated before the school's local today must be **justified in words** — the same contract
`void_invoice`, `adjust_invoice` and `reverse_payment` already impose on every correction. The
reason is stored on the row (`payments.backdate_reason`, `expenses.backdate_reason`) and the
audit entry records `received_on`, `entered_on`, `days_back` and the reason, so a past month can
be explained **from the month that changed**.

Deliberately **not** refused: a school must be able to enter Saturday's takings on Monday, and a
migrating school must be able to load its history. A same-day entry needs nothing and is never
marked as late. The property gained is that there is **no silent path**.

The reason travels on a transaction-local setting (`app.money_backdate_reason`) rather than a new
function parameter, because `record_payment` must keep exactly one signature — see the mistake
below.

### A mistake I made inside this fix (caught by an existing test)

My first attempt added a tenth parameter to `record_payment` (a `record_payment_late` overload).
`test:db` went red on **S2-049**: that defect was precisely a ten-argument `record_payment` that
accepted an allocation cap, and its regression test pins that `record_payment(…, null, <cap>)`
resolves to **no function at all (42883)**. My overload made that call resolve again — reviving
the shape of a closed defect. A second attempt (a differently *named* function) broke the "only
`sync_gateway_order` may reach the capped body" assertion. Final design: **no new function, no
new parameter**; the action sets the transaction-local reason on the connection it already holds.
`schema_migrations` then refused to re-apply an edited migration, so I had to reset those three
entries — the same trap as Session 15, now recorded.

### Verification

| Gate | Result |
| --- | --- |
| `tests/db/section2-backdating.test.mjs` | **9/9** |
| Saboteur (rules removed, expense trigger dropped, guard made definer) | **6 of 9 red**; the 3 "must still work" controls stay green |
| `test:db` | **478/478** on a fresh, provisioned **118**-migration build (baseline 469, +9) |
| `npm test` | **263/263** |
| `test:migrations` / `test:migrations:populated` | PASS / PASS |
| typecheck / lint | PASS |
| auth / storage / concurrency | PASS |
| `check:rls` / `audit:rls` | PASS |
| `auth:preflight` / `runtime:preflight` | PASS / `{"ok":true}` |

### UI: the `22023` contract

`finance/actions.ts` now maps each refusal onto the field that caused it, with a localised
message (EN + SW), instead of collapsing every date error into "Enter a valid date":

| Database refusal | Field shown | Message key |
| --- | --- | --- |
| future date | `received_on` / `incurred_on` | `v.dateFuture` |
| before the school's accounting | `received_on` / `incurred_on` | `v.dateBeforeAccounting` |
| late entry with no reason | `backdate_reason` | `v.lateReason` |

Every finance server action is wrapped in `safe()` → `dbError()`, which already returns the
database's own `22023` sentence as a toast for refusals it cannot attribute to a field. The
payments form and the expenses dialog gained the optional reason field, so the ordinary
same-day entry is unchanged.

### Still open (unchanged conclusions)

- **No period close.** The control is now disclosure. A real close (immutable, operator-approved
  reporting locks) remains a feature, not a silent repair.
- **Expired academic year** still permits backdating within it — now disclosed.
- **Timezone drift** ±1 day maximum, measured above.
- Real provider / production behaviour: **NOT VERIFIED.**

### The browser suite caught my new field twice — both were real

Production browser acceptance went red on the first two pushes of this session. Both failures
were caused by the new optional "backdating reason" input, and both are worth recording because
the first fix was wrong for a reason I had to learn from the log rather than guess:

1. **Accessible-name collision.** The expense dialog now holds both `Date` and the new field, and
   `getByLabel("Date")` is a case-insensitive *substring* match — so my first label, "Reason for
   the earlier date", contained the word **date** and made that locator resolve to two elements
   (strict-mode violation). Fixed as product text, not just a test: the label is now
   **"Reason for backdating"** / "Sababu ya kuandika kwa tarehe ya nyuma", which keeps the word
   out of the same dialog.
2. **`exact: true` can never match a required field.** A required label renders as `Name *`, so
   `getByLabel("Reason", { exact: true })` waits forever — the run took 6m25s and reported
   "Test ended" rather than a mismatch. The locators now use anchored patterns tolerant of the
   asterisk while still picking exactly one field:
   `getByLabel(/^Date(?! received)/)` and `getByLabel(/^Reason(?! for backdating)/)`.

The spec now also derives `today` from **the school's timezone** instead of the runner's UTC date,
because the form caps at the school's today and the database refuses a future date.

I could not run Playwright locally (no browser binaries and the CDN is unreachable from this
sandbox), so both fixes were reasoned from the check annotations and then confirmed by CI —
first one still failing differently, second one green. That is a slower loop than a local run and
is recorded here as such.

**Result:** Production browser acceptance **PASS** (24 tests, 2m42s) on `14a2ea0`.

---

## Session 18 — S2-056 Period Close, plus two defects it exposed

**Severity: Medium (S2-056 was a recorded gap), High for S2-058. Status: both fixed and verified. Migrations `…000075` (periods), `…000076` (gate), `…000077` (accounting floor).**

### What the user asked for, and what each answer is

| Ask | Answer |
| --- | --- |
| Close the expired-academic-years / backdating loophole, or disclose it | **It was a real hole, and worse than disclosed.** See S2-058 below. Closed. |
| Build Period Close, or at least a table of closed months | **Built.** Closed months refuse new money in the database, with a trail and a permission split. |
| Do expenses and invoice adjustments carry the same disclosure rules as payments? | **Expenses: yes.** **Adjustments: not applicable, and that is sound.** Adjustments and reversals have *no business date at all* — `_apply_late_fees`, `_apply_early_payment` and `adjust_invoice` never set `created_at`, and `authenticated` cannot insert into those tables. There is no date to backdate, so there is nothing to disclose. |

### S2-058 — the accounting floor was derived from a table the school could widen

S2-054 refuses money dated before "the school's accounting begins", computed as
`min(academic_years.starts_on)`. `academic_years` is writable by the app role with plain
`INSERT`/`UPDATE`/`DELETE` under **`academics.manage`** — a permission the `academic_officer`
role holds with **no finance rights at all**. Measured on a fresh migrated database:

```
1. record_payment(received_on => '2019-01-01')          -> refused (22023)
2. update academic_years set starts_on = '2019-01-01'   -> ACCEPTED
   audit row: action='update', metadata={changed_columns:[starts_on]}
3. the SAME 2019 payment                                -> ACCEPTED
4. insert a brand-new 2018 academic year                -> ACCEPTED, floor now 2018-01-01
```

The S2-055 disclosure still captured the reason, but the **boundary it was measured against was
moved by someone who cannot record money**. Two permissions leaked into each other: an academic
desk could widen a financial control.

**Fix (`…000077`)**: the accounting start is append-only through the app role. Creating a later
year, renaming, and moving a start **later** (all tightening) stay free; moving a start
**earlier**, or creating a year that starts before the current floor, is refused (`42501`). The
lower bound is now exposed once as `school_accounting_start(school)` so the guard and any future
reader cannot disagree.

### Two self-corrections in this cycle

Both are the same failure mode: a control that *reported* success while doing nothing.

1. **The invoice gate watched the wrong date.** `generate_invoices_v2(billing_on => '2026-03-01')`
   writes `issued_on = today` and `billing_period = 2026-03-01`. The first version of the gate
   checked `issued_on` only, so:

   ```
   generate_invoices_v2 billing_on=2026-03-01 into a closed 2026-03 -> n=1
   invoice_number INV-2026-000001, issued_on 2026-12-05, billing_period 2026-03-01
   ```

   A closed month was billed, and the probe I had written reported **ACCEPTED** because it ran
   as the owner and the invoice run created nothing at all until the fee fixture was complete
   (`n=0`). "Accepted" and "did nothing" look identical unless you count rows. Fixed: the guard
   checks `billing_period` as well, for insert and for `update of billing_period`.

2. **The platform-admin exemption was unreachable, making the floor a one-way door.**
   A platform administrator is not a member of the school and holds no `academics.manage`, so
   the RLS policy on `academic_years` filtered the row away and the `UPDATE` affected **zero
   rows and raised no error** (`rowCount=0`). The exemption could never fire, and a school
   onboarded in December could never load its January takings. Measured, then replaced with a
   real door: `platform_set_accounting_start(school, date, reason)` — platform-admin only,
   reason required (5+ chars), **widening only**, audited as `finance.accounting_start_widened`.

### S2-056 — what a closed month actually means

- **Close** needs `finance.manage_fees` (accountant). **Reopen** needs `finance.approve_refund`
  (headmaster) — so the desk that records the money is not the desk that reopens the month.
  The owner holds `*` and can do both; that is stated, not hidden.
- A month with no row is **open**. Closing a **future** month is refused (`22023`); closing an
  already-closed month or reopening an open one is refused (`55000`).
- **Gated**: `payments.received_on`, `expenses.incurred_on`, `invoices.issued_on`,
  `invoices.billing_period`.
- **Deliberately not gated**: `_apply_late_fees` (gating it would silently stop penalties), and
  refunds/reversals of a closed month (they correct real money and are audited).
- `financial_periods` has **no direct write for `authenticated`** — SELECT only, so the RPCs
  cannot be bypassed by writing the table.
- Trail: `financial_period_events` (append-only, reason + actor) and audit actions
  `finance.period_closed` / `finance.period_reopened`.
- This is an **admission gate plus a trail**, not an accounting close with carried balances.

### Measured evidence

```
probe before fix        generate_invoices_v2 billing_on=2026-03 (closed)  -> n=1, invoice created
probe after fix         same                                             -> 22023 billing period 2026-03 is closed
                        generate_invoices_v2 billing_on=2026-05 (open)    -> n=1, repeat run -> n=0 (still dedupes)
                        record_payment 2026-03-15 (closed)                -> 22023
                        insert expense  2026-03-20 (closed)               -> 22023
                        record_payment 2026-05-15 (open)                  -> ACCEPTED
                        reopen by accountant                              -> 42501 finance.approve_refund required
                        reopen by headmaster                              -> ACCEPTED, payment into March now accepted
                        widen academic year 2026 -> 2019                  -> 42501 (was ACCEPTED)
                        insert new 2018 year                              -> 42501 (was ACCEPTED)
                        legitimate: later year / rename / narrow start    -> ACCEPTED
                        platform_set_accounting_start with reason         -> ACCEPTED + audit row
                        platform_set_accounting_start to narrow           -> 22023 (widening only)
```

**Regression test:** `tests/db/section2-financial-periods.test.mjs` — 15 tests.
**Sabotage:** removing the accounting-floor trigger → 4 failures; reverting the invoice gate to
`issued_on` only → 6 failures; dropping the payments trigger → 6 failures. The tests fail when
the fix is removed, which is the only proof that they test anything.

**Gates on a fresh database (`s18b`, 121 migrations):** db suite **493/493**, unit **263/263**,
`typecheck`, `lint`, `next build` all clean. Runtime role `shuledesk_app_test` verified to be a
member of `authenticated` with `EXECUTE` on both new functions — otherwise every guard here would
silently skip in production while passing as the owner in tests.

### Not verified, and recorded rather than fixed

- **Production behaviour is NOT VERIFIED.** Everything above was measured against a local
  PostgreSQL 16.16 with a fixture school; no real provider, real tenant or real money was used.
- **DELETE on `academic_years` is still free** and cascades into terms, enrollments, fee
  structures and exams. It can only *tighten* the accounting bound, so it is not a bypass, but
  the cascade itself deserves its own look (S2-059, recorded, not fixed).
- A closed month is not a legal close: nothing carries balances forward, and an expense can
  still be *corrected* by reopening. The gate stops silent additions, not restatement.

---

## Session 19 — the three surfaces around Period Close

**Severity: High for S2-060 (a real charge was rejected and invisible), Medium for S2-059 (silent history loss). Status: both fixed and verified. UI verified in a browser. Migrations `…000078` (late charge), `…000079` (delete keeps history).**

### 1. Is there a Period Close UI?

Yes — a "Closed months" panel on `/finance/balances`. It renders from
`financial_periods` and is permission-aware: **Close a month** appears for
`finance.manage_fees` (accountant), **Reopen** appears only for `finance.approve_refund`
(headmaster). Both go through the RPCs, so the database still decides; the UI only hides
buttons.

Verified in the browser this cycle, not just in code: a new Playwright test closes March as
the accountant, asserts the accountant sees **no** Reopen button, then reopens as the
headmaster and asserts the row flips `closed -> open`. The e2e suite runs in CI against a
production build; I cannot run Playwright in this sandbox (no browsers), so the local evidence
is the type check plus the CI run on this PR.

### 2. A late AzamPay payment in a closed month — S2-060

First, what actually happens today: the AzamPay webhook **ignores callbacks by design**
(`/api/payments/azampay/webhook` answers `IGNORED`, because MNO checkout has no callback
contract). Settlement is server-side polling through `verifyAndSettleOrder` ->
`settle_verified_gateway_order`. So the question is what the *settlement* path does.

**It crashed.** The settlement dates the payment with the server's `current_date`; if that
date is inside a closed month the period gate raised `22023` straight out of the function, the
caller rolled back and answered "Settlement failed":

```
settle -> 22023 The period containing 2026-12-05 is closed.
gateway_orders.status = 'pending'   payment_id = null
payments written = 0                unmatched_payments = 0
gateway_events = ['created']        <- nothing recorded the refusal
```

The money was real at the provider and the school could see nothing: no payment, no queue
item, and an order still `pending` that a later poll would try to settle again.

**How this arises in practice.** A school cannot close the month it is in, so the ordinary
case is safe. It becomes reachable when the settlement date and the closed month disagree:
the settlement uses the **server's** date while `close_financial_period` uses the **school's**
timezone. A school at UTC+3 reaching a new month before the UTC server (or the reverse) is
enough. That is the same ±1-day drift recorded in Session 17, now attached to a second
control.

**Fix (`…000078`)**: a verified charge in a closed month is **parked**, not rejected — the
queue already exists for exactly this (`late_after_closure`, the documented late-payment
path). Measured after:

```
settle -> {status: unmatched, reason: closed_period, policy: closed_period_review}
gateway_orders.status = 'paid', close_reason = 'closed_period_held_for_review'
unmatched_payments: 1 row, 100000.00 TZS, pending_review
gateway_events: 'unmatched-closed-period'
```

The order is stamped `paid` because the charge did happen at the provider — leaving it
`pending` is what invites a second settlement. `payment_id` stays null: nothing was credited.
`webhook.ts` now answers "The month is closed; the payment is held for review" instead of
"Settled", so finance is told the truth and a human decides.

**Design decision, stated:** parking is not settling. A closed month still gains no money
automatically; the row waits in the review queue until someone resolves it — and if they
resolve it into the closed month, the gate refuses and they must reopen first.

### 3. S2-059 — deleting an academic year — PROPOSED, then fixed

The fear was orphaned or destroyed financial records. Partly unfounded, partly real:

| Dependent table | On delete of the year | Outcome |
| --- | --- | --- |
| `student_enrollments`, `fee_structures`, `invoices` | NO ACTION | **Refused** (`23503`). No money can be orphaned. Sound. |
| `terms`, `teacher_assignments`, `timetable_slots`, `exams` | CASCADE | **Silently deleted** |
| `exam_results` (via `exams`) | CASCADE | **Silently deleted** — every mark, with who entered it |

Measured on a year that holds history but no money (no enrollments, no invoices — e.g. exam
records imported before enrollment):

```
delete from academic_years where id = <2025>   -> ACCEPTED (rowCount=1)
terms 1 -> 0,  exams 1 -> 0,  exam_results 1 -> 0
```

One statement by a user with `academics.manage` — a permission with no finance rights — erased
a year, its terms, its exams and every mark inside them. `exam_results` carries `entered_by`
and `entered_at`: it is the only provenance for a grade, and nothing outside that chain points
at it.

**Fix (`…000079`)**: `exams` and `terms` become NO ACTION (and term -> exam likewise), plus a
delete trigger that refuses a year still holding terms or exams with a message naming the
count. `teacher_assignments` and `timetable_slots` keep their cascade deliberately: they are
current-state rosters with no historical evidence. A school that truly wants a year gone still
can, in the deliberate order: exam (its marks follow), term, year. Measured working.

The cascade was unused: no app path and no database function deletes an academic year.

### Measured evidence and sabotage

```
S2-060 park removed from the settlement function        -> 2 test failures
S2-059 guard dropped + exam cascade restored            -> 4 test failures
```

**Regression tests:** `tests/db/section2-period-close-surfaces.test.mjs` (9) and a browser test
appended to `tests/e2e/finance-lifecycle.spec.ts`.
**Gates on a fresh database (`s19a`, 123 migrations):** db **502/502**, unit **263/263**,
`typecheck`, `lint`, `next build` clean.

### Not verified, and recorded rather than fixed

- **Production behaviour is NOT VERIFIED.** No real AzamPay callback was received — the
  endpoint ignores them by design — and no real tenant was used. The settlement path was
  exercised with a settlement token, which is the same entry point the poller uses.
- The webhook still ignores callbacks. That stays a **feature gap, not a defect**: until AzamPay
  documents a callback contract the poller is the only trustworthy source. Recorded, not changed.
- S2-060's park depends on `record_unmatched_payment`, which requires no particular permission
  because it is called inside a definer function — unchanged this cycle, and covered by the
  existing settlement tests.

### S2-061 — a CI failure that was a test asserting the wrong thing

The first run of this PR failed "Database and identity". The failing assertion was not mine and
not new; it had been passing by luck:

```js
assert.deepEqual((await role("sms_service","select * from public.claim_sms_outbox(1)")).rows,[]);
```

`claim_sms_outbox` claims **any** queued SMS in the database — correct for a global worker — so
this asserted *"nobody else has mail in flight right now"*, not a role contract. It failed when
another suite had a message queued at that instant (`section1-acceptance` requeues one and rolls
back only at the end of its file, so it was visible to a concurrently running file), and passed
in isolation. My cycle-19 changes did not cause it; they changed timing enough to expose it.

Measured, by planting exactly one queued SMS and running the old assertion:

```
OLD assertion: FAILS -> Expected values to be strictly deep-equal: | rows: 1
                        body: 'Queued by another suite'
NEW assertion: passes with the row present and with it absent
```

**Fix:** the assertion now tests the contract instead of the world — a claim returns a
provider-shaped row when there is one, and the queue is reachable **only** through the claim:
`authenticated` and `maintenance_service` are denied `select id from public.message_outbox`,
which is the property that actually matters. Also added the `params` argument the helper lacked.

Two earlier drafts of this fix were wrong and were measured wrong, not guessed: the first used
`is_school_member` (no execute privilege for `sms_service`), the second inverted the
"worker is not a school member" check into the same function. Both failed loudly, which is why
the final version only uses functions the worker may call.

---

## Session 20 — the three surfaces around the parking queue

**Severity: High for S2-063 (money leaving with no record), High for S2-062 (a false "Settled"), Medium for S2-064. Status: all fixed and verified. Migrations `…000080`, `…000081`, `…000082`.**

### 1. Is there a UI for the parking queue? — Yes, and it already worked

`/finance/unmatched-payments` (linked from `/finance/payments` as "Unmatched review") lists every
parked charge with expected vs **provider-confirmed** evidence, a status filter, and a detail page
with the observations and the decision history. Decisions are `applied`, `refund_required` and
`dismissed`, each with a mandatory note, written to `unmatched_payment_resolutions` and audited.
The `late_after_closure` / `closed_period` parks from S2-060 land in exactly that list.

What was **missing** was on the money side, not the review side — see S2-063 and S2-064.

There is one thing the queue does **not** do: it cannot move a charge into a specific open month.
Applying a charge credits an invoice *now*; the money is dated the day it is recorded, with the
S2-055 backdating reason. Assigning money to an arbitrary period would be a restatement, which
this product does not have. Recorded as a deliberate limit, not a gap in the UI.

### 2. Expense approvals — there is no approval workflow at all

`expenses.status` is `recorded | voided`. There is no `submitted`, no `approved`, no approver
column. Measured on the live schema:

```
expenses.status check  ->  ('recorded','voided')
void_expense           ->  requires finance.manage_expenses, i.e. the same permission that creates it
```

So a bursar with `finance.manage_expenses` can create an expense, and can void their own
expense with a reason. `headmaster` cannot see expenses at all (`finance.manage_expenses` is held
by `accountant` and `school_owner` only; the headmaster has `finance.view`, `finance.approve_refund`).

**This is a feature gap, not a defect**, and it is recorded rather than built: a maker-checker
expense workflow changes who can spend the school's money, and that is a product decision the
user has not made. The one honest control that exists is the trail — every expense and every void
is audited, and a void needs a written reason.

### 3. Refunds and the parked queue — two real defects

**S2-062 — parked money was reported as paid.** A parked charge is `gateway_orders.status='paid'`
with `payment_id = null` (S2-060 needs that so a later poll does not settle it twice). Both
idempotent replay guards answered from the status alone:

```
replay settle -> {status:'paid', payment_id:null}   -> webhook.ts answered "Settled"
```

The school was told the invoice was credited while the money sat in the review queue. The same
class of lie S2-007 fixed for refunded orders, reintroduced by the park. Fixed by naming the
parked shape — the queue is authoritative, and a replay answers
`{status:'unmatched', reason:'awaiting_review'}`, which the caller reports as
*"held for review; it has not been credited"* (409, EN+SW).

Also closed: a refund decided in the queue left the order saying `paid`, so a replay after a
refund would claim it was paid. Refunded-in-queue now answers `{status:'rejected',
reason:'payment_refunded'}`, the same terminal refusal as an order refunded through
`reverse_payment`.

**S2-063 — "refund required" was a status, not a fact.** A parked charge has no payment row, so
the normal refund path cannot reach it (`refund_payment(unmatched_id)` answers `P0002`). The
queue's `refund_required` decision only flipped the row:

```
resolve_unmatched_payment(id,'refund_required','parent asked for a refund')
  -> status='refund_required', resolved_at=now()
  -> no reversal, no provider reference, no amount, no record that money left
```

If the refund was then done in the M-Pesa app, nothing in this product showed it. Fixed with a
two-step state machine, mirroring the period close:

| Step | Who | What it records |
| --- | --- | --- |
| request (`refund_required`) | `finance.record_payment` (accountant) | intent + note + audit `payments.unmatched_refund_requested` |
| complete (`complete_unmatched_refund`) | `finance.approve_refund` (headmaster) | provider reference + amount + time + actor + audit `payments.unmatched_refunded` |

A reference is required (4+ chars), a completion cannot be repeated (`55000`), and a
completeness check makes a reference without a completion impossible. The UI shows the
completion form only to the holder of `finance.approve_refund`, and shows the recorded reference
once it exists.

**S2-064 — applying a charge left the order pointing at nothing.** `resolve_unmatched_payment(...,
'applied', payment)` credited the invoice and closed the queue row but never wrote the payment
onto `gateway_orders`, so the order kept `payment_id = null` and
`close_reason = 'closed_period_held_for_review'` forever. Measured: after `applied`, a replay
still answered `{status:'paid', payment_id:null}` — the amount was right and the reference was
missing, which is exactly what a later refund needs to reach real money. The applied decision now
links the payment and clears the review reason.

### Two self-inflicted regressions, caught by the suite

Both were mine, both were caught by existing tests rather than by review:

1. **I granted `authenticated` EXECUTE on `sync_gateway_order`** while re-creating it. S2-050
   deliberately keeps that allocation core owner-only. Caught by the S2-050 test; the migration
   now restores the revoke and grants nothing.
2. **My first "undecided" predicate was too blunt.** "Any pending queue row" fired on the
   partial-capacity branch (S2-015), which legitimately settles what an invoice absorbs **and**
   parks the remainder on the same order — and which calls `sync_gateway_order` *after* writing
   the queue row. Measured: a valid partial settlement answered `awaiting_review` with the order
   stuck at `pending`. The predicate now names the parked shape (order `paid`, no payment,
   queue row pending), which is invisible to the internal follow-up and catches the replay.

### Measured evidence

```
S2-062 replay of a parked order      before {status:'paid',payment_id:null}   after {status:'unmatched',reason:'awaiting_review'}
        replay after a queue refund  before claimed paid                      after {status:'rejected',reason:'payment_refunded'}
S2-063 request refund                before status only                        after intent + audit, no money claimed
        complete without reference   before n/a                               after 22023
        complete as accountant       before n/a                               after 42501 (needs finance.approve_refund)
        complete properly            before n/a                               after reference+amount+actor+audit
        complete twice               before n/a                               after 55000
S2-064 apply a parked charge         before order.payment_id=null              after linked, close_reason cleared
```

**Sabotage:** queue guards neutered -> 3 failures; refund completion removed -> 5 failures;
applied-payment link removed -> 6 failures.

**Regression tests:** `tests/db/section2-parked-money-state.test.mjs` (10) plus an e2e test that
completes a refund through the UI as the headmaster and asserts the accountant has no such control.
**Gates on a fresh database (`s20b`, 126 migrations):** db **512/512**, unit **263/263**,
`typecheck`, `lint`, `next build` clean.

### Not verified, and recorded rather than fixed

- **Production behaviour is NOT VERIFIED.** No real AzamPay callback (the endpoint ignores them by
  design), no real tenant, no real refund executed against a provider.
- **Expenses have no approval workflow** — recorded above, deliberately not built.
- The queue cannot assign a charge to a chosen open month; applying records money today.
- `complete_unmatched_refund` does not talk to any provider API: it records the reference the
  operator provides. Whether that reference is genuine is a reconciliation question this cycle
  did not touch.

### S2-065 — the queue was invisible to the person who must release the money

The first CI run of this cycle failed one browser test: the headmaster saw no
"Confirm refund completed" button. That was not a locator problem.

The review queue was readable only with `finance.record_payment`, in the **RLS policy** as well as
the page. The headmaster holds `finance.view` and `finance.approve_refund` but not
`finance.record_payment`, and alone holds the permission that completes a refund (S2-063). So the
one person who could finish a refund could not see what needed finishing:

```
headmaster: finance.view = true, finance.record_payment = false
select from public.unmatched_payments as the headmaster -> 0 rows (RLS, no error)
```

Which means S2-063's fix was, in practice, reachable only by the school owner. A silent empty
list is the worst shape for this bug: no error, no warning, just nothing to do.

Fixed at the source (`…000083`): reading the queue is `finance.view` work; deciding a charge stays
`finance.record_payment`; completing a refund stays `finance.approve_refund`. The page hides each
control accordingly, so a headmaster sees the charge and the completion form but no decision form.

Verified the widening did not overreach:

```
headmaster of school A sees 1 row (A's), not the other school's
teacher (no finance permissions) sees 0
owner of school B cannot read A's row
headmaster can see the charge but resolve_unmatched_payment -> 42501
```

**Regression tests:** three more in `section2-parked-money-state.test.mjs` (13 total), including a
cross-school isolation check, and the browser test that found it now completes a refund as the
headmaster and asserts the accountant has no such control.

### S2-066 — a queue row without an expected amount blanked the whole review page

The refund test could not get past the first assertion: the review page did not render for
anyone, not just the headmaster. The body was the app's error boundary, so this was a render
failure, not the permission failure it looked like at first.

`unmatched_payments.expected_amount` and `expected_currency` are **nullable** — the original
`record_unmatched_payment` inserted neither, and only the evidence-aware writers fill them. The
detail page called `item.expected_currency.trim()`, and the DAL typed both as non-null strings,
so the type did not warn anyone. Any row lacking them threw and the page was replaced wholesale.

The webhook and platform-settlement paths (the only callers in `src/`) always pass both, so no
live traffic could hit this. It was reachable through data that the schema permits, and one bad
row would hide an entire queue from the people responsible for the money.

**Fix:** the list and detail reads coalesce to the queue row's own `amount` and `currency`, which
are NOT NULL, so the page can never divide by a missing value.

**Regression tests:** `tests/unit/unmatched-review-render.test.mjs` asserts both queries carry the
coalesce; reverting the read to the raw nullable columns fails it (measured: 2 pass / 1 fail).

### S2-067 — the headmaster could read the refund queue and had no way to reach it

S2-065 made the queue readable with `finance.view`, which the headmaster holds. The only link to
it lives on the payments page and was rendered for `finance.record_payment`, which the headmaster
does not hold. The permission was fixed in the database and the page, but the door was still
locked — the capability existed and was unreachable.

**Fix:** the link follows the same gate as the page it points at (`finance.view` or
`finance.record_payment`). Recording a payment stays restricted to `finance.record_payment`.

**Regression tests:** the same file asserts the link's gate and that the refund-completion control
stays on `finance.approve_refund`. Sabotage: narrowing the link back to `record_payment` fails it
(measured 2 pass / 1 fail).

### S2-068 — the database test suite was green in the morning and red after 21:00 UTC

While re-verifying, `test:db` went from 515/515 to 463/515 with no product change. The cause was
the clock, not the code: the school day is `Africa/Dar_es_Salaam` (UTC+3), so between 21:00 and
24:00 UTC the school's today is the server's tomorrow. Tests that date money with `current_date`
were then asking `record_payment` for an entry one day in the past, and S2-055 correctly refused
it as a backdated payment without a reason. Seventeen suites shared the root cause.

This is the test harness disagreeing with the product about what "today" means — S2-026 and
S2-054 already established that the school's calendar day is the product's day. The tests were
pinned to the school's zone at connect time (`tests/db/session-timezone.mjs`, loaded by
`test:db`), not the product changed.

Measured: without the pin, 463/515; with it, **515/515** with the database default deliberately
reset to UTC, so the pin is doing the work rather than a local database setting.

One test also restored the session to a hardcoded `"UTC"` after deliberately moving it. Because
the whole file runs inside a single transaction, that leaked into every later test. It now calls
`reset timezone`.

**Not a product change:** production always passes an explicit date
(`recordPaymentAction` → `record_payment(..., d.received_on, ...)`), so no user-visible behaviour
changed here. One latent inconsistency is recorded rather than silently repaired: inside
`record_payment`, a *missing* date falls back to the server's `current_date` while the future-date
check uses the school's day, so the two would disagree for three hours a day if a caller ever
omitted the date. No caller in `src/` does. Not fixed, because an unapplied behaviour change is
worse than a recorded gap.

## Session 21 — expense approval, the school's day, and the sweep

### S2-069 — an expense was spending the moment the spender said so

Measured on a fresh database as the roles a browser session becomes:

```
accountant records an expense          -> status 'recorded', counted as spend immediately
who approved it                        -> nobody; there was no such column
void_expense as the same accountant    -> allowed (SECURITY DEFINER, asks only the caller's perm)
headmaster's expense powers            -> none in the catalogue at all
```

The person who spent the money was also the person who decided it counted, and could erase the
evidence of it. This is the gap cycle 20 recorded rather than silently built; cycle 21 builds it.

**Now:** an expense is a request until a different person approves it.

- `status in ('pending','approved','rejected','voided')`; insert lands on `pending`.
- `finance.approve_expense` added and backfilled onto every existing school's `headmaster` and
  `school_owner`. The backfill selects roles by what they already hold (manage_expenses **and**
  approve_refund), so an accountant — who holds only the first — is deliberately excluded.
- `decide_expense(uuid,text,text)` is the only deciding path and refuses three ways:
  no permission (`42501`), **the recorder deciding their own expense** (`42501`), and anything
  that is not `pending` (`55000`). Rejecting or voiding requires a reason of 5+ characters.
- `void_expense` now routes through it, so the old single-handed erase is gone.
- Approval completeness is a CHECK, not a convention: `approved` requires `approved_by` and
  `approved_at`; `rejected` requires its own pair plus a reason.
- Only `approved` expenses count in the monthly spending figure.
- Existing expenses were grandfathered to `approved` (user's decision): they are already in the
  books, and silently dropping that spend would rewrite history.

**Measured after**, as real roles in a real school:

```
accountant records            : pending
monthly spend counts it       : 0
accountant approves own       : 42501 You cannot approve expenses in this school
headmaster approves           : approved, approved_by/approved_at recorded
spend now                     : 50000.00
approve twice                 : 55000 Only a pending expense can be decided
reject with no reason         : 22023
owner records their own       : pending
owner approves their own      : 42501 You cannot decide an expense you recorded yourself
headmaster approves it        : approved
accountant UPDATEs the row    : 42501 permission denied for table expenses
approver reads the row        : 1 row   (RLS: finance.view is held, so the request is visible)
```

**Regression tests:** five rewritten/added cases in `rls-hardening.test.mjs` (batch D) and a
browser test (`tests/e2e/expense-approval.spec.ts`) that records as the bursar, proves the page
says "someone else must approve it", then approves as the headmaster and checks the spend moved.

### S2-070 — money was booked on the server's day, not the school's

This one came out of investigating item 2, and it is the most serious defect of the cycle. Two
notions of "today" lived in one function:

```
v_on    := coalesce(p_received_on, current_date)        -- the server's clock
v_today := (now() at time zone v_tz)::date             -- the school's calendar
```

For three hours a day (21:00–24:00 UTC with `Africa/Dar_es_Salaam`, UTC+3) they disagree, so the
product booked today's money under **yesterday** and then refused it for being backdated without
a reason:

```
record_payment(..., received_on = null)    -- the ordinary "cash taken today" call
  -> REFUSED: "A payment dated 2026-12-05 (1 day(s) before today) needs a reason for the late entry."
     the school's day was 2026-12-06
```

A cashier cannot take a payment for three hours a day. The same clock decided the gateway path
(`sync_gateway_order` passed `current_date` to `_record_payment_capped`), so an online payment
taken just after local midnight was filed a day early — and when that day fell inside a closed
month, S2-060 parked an ordinary payment for review. That is one mechanism by which money that is
not late reaches the headmaster's queue.

**Fix:** `school_today(p_school)` — one expression, used for the booking date, the reason
judgement and the closed-period decision. Nothing else in the RPC changed: the future-date check,
the closed-month gate, the backdate-reason gate, the advisory lock and the idempotency block are
byte-identical.

**Measured after:** `record_payment` with no date books `2026-12-06`, the school's day.

**Regression tests:** `section2-booking-day.test.mjs`. The behavioural test parks the *session* on
`Pacific/Kiritimati` (UTC+14) and the *school* on `Pacific/Pago_Pago` (UTC-11) — 25 hours apart, so
their dates can never coincide — and asserts the payment lands on the school's day and not on the
session's. Sabotage: reverting `_record_payment_capped` to `current_date`, and reverting
`sync_gateway_order`, each fail the suite (measured 2 pass / 1 fail, twice).

### Item 2 — is "assign parked money to a chosen open month" needed? No.

Measured end to end on a closed month (September 2026), as the accountant:

```
close 2026-09                                  -> closed
invoice in 2026-09, balance 200000
money arrives TODAY for it                     -> accepted (payment recorded)
that invoice's balance                         -> 0.00
income booked IN September                     -> 0 (unchanged)
backdate the money INTO September              -> REFUSED "The period containing 2026-09-01 is closed"
```

The booking date of a payment is its `received_on` (today), never the invoice's `billing_period`,
so Period Close keeps its meaning — "no new money is booked into this month" — while an old debt
settles cleanly. A "choose an open month" control would set today's money onto a different day and
restate a month that was already reported: a no-op at best. Recommended: do not build it.

A refinement is noted for a future cycle, not built: `applied` currently requires a *confirmed*
payment on the same invoice with an exact amount/currency match, so when the gateway parks an
ordinary post-midnight payment (S2-070), the accountant's route is "record the money today, then
apply it" — two steps. With S2-070 fixed, most of those payments no longer park at all.

### S2-071 — the sweep: no silent mutations

Probed every financial mutation a browser can reach, as the headmaster:

```
payments / payment_allocations / payment_reversals / receipts       42501
invoices / invoice_items / invoice_fee_snapshots                    42501
financial_periods / financial_period_events                         42501
late_fee_applications / early_payment_applications                  42501
unmatched_payments / gateway_orders / discount_rules                42501
expenses UPDATE / DELETE / approve-by-hand                          42501
INSERT into payments / receipts / invoice_items / reversals         42501
```

The application role holds no write grant on any money-derived table; the only directly writable
financial tables are expense intake and fee master data, each behind `finance.manage_fees` or
`finance.manage_expenses` with RLS and audit triggers.

Separation of duties in the RPC layer:

```
accountant reverse_payment      -> 42501 Permission denied   (may take money, may not reverse it)
accountant adjust_invoice       -> invoice-lookup failure, i.e. past the permission gate? NO:
                                   headmaster adjust_invoice -> 42501 Permission denied
headmaster void_invoice         -> 42501 Permission denied
accountant close_financial_period -> 42501 Permission denied
headmaster reverse refund       -> 22023 A refund requires the provider refund reference
```

**Regression tests:** `section2-no-silent-mutations.test.mjs` — six cases including the grant
census (fails if a future migration opens a direct write path), the headmaster's 11 refused
mutations, the role-separated RPCs, and "only approved expenses are spending, and the recorder
cannot decide it".

### Evidence

| suite | cycle 20 | cycle 21 |
|---|---|---|
| db | 515 | **528** |
| unit | 266 | **266** |
| browser | 26 | 27 |
| tsc / lint / build | clean | clean |

**Unverified:** production behaviour, real AzamPay traffic, real provider refunds, real tenants.
All of the above is a local PostgreSQL 16 and a local browser.

## Session 22 — the guided adversarial audit of the money path, and its four defects

Cycle 21 shipped expense approval (S2-069), the school's booking day (S2-070) and the
silent-mutation sweep (S2-071), and every suite was green. This session ran the Cloudflare
`security-audit` skill's attack-class checklists against the financial money path as a targeted,
guided audit — no artifact, findings in chat, one narrow surface. It found four defects that the
green suites had not.

Every probe below ran as the role a browser session becomes (`set local role authenticated` plus
a JWT claim), inside a rolled-back transaction, on a freshly migrated database.

### S2-072 F1 — a closed month accepted expense decisions

The period gate on `expenses` is a trigger declared `before update of incurred_on`, but
`expenses_guard` forbids changing `incurred_on` on any existing row and `authenticated` holds
column-level UPDATE on only `(status, void_reason)`. **That trigger can never fire.**
`decide_expense` had no period check of its own, so the one path that actually moves a month's
spend — the status transition — was the one path the gate did not cover.

Measured in one school:

```
pending expense, 75,000, dated in month M
accountant closes M (finance.manage_fees)            accepted
headmaster approves it AFTER the close                ACCEPTED
approved spend dated in M:  0  ->  75,000.00
```

The close was audited, the approval was audited, and the figure that had just been signed off
moved anyway. Inserting a *new* expense into M was correctly refused (22023), so the gap was
precisely the decision.

**Fix:** `decide_expense` refuses a decision whose `incurred_on` sits in a closed period (22023,
with a hint naming the reopen). Measured after: the approval is refused, the month stays at 0,
the row stays `pending`; rejecting is refused too; reopening the month lets the same approval
through and the figure moves exactly once.

### S2-072 F2 — a refund on a charge the provider never confirmed

`resolve_unmatched_payment` demanded `evidence_status='provider_confirmed'` with a non-null
provider amount and currency only on the `applied` branch. The `refund_required` branch demanded
nothing, and `complete_unmatched_refund` checked status, `refunded_at` and reference length —
never evidence. The UI made it easy: the "Confirm refund completed" form rendered whenever
`status='refund_required'` and `refund_reference` was null, while the evidence section on the
*same page* printed "Not provider-confirmed".

Measured through the real path (webhook parks a charge the provider called "paid" with no amount,
transaction id or reference → `evidence_status='unverified'`, `provider_amount` null):

```
owner marks it refund_required                    ACCEPTED
owner completes the refund (MPESA-XX-771)         ACCEPTED
refunded_amount                                   20,000.00
payments ever credited for that school            0
```

The books recorded 20,000.00 going back out on money that was never received or verified. An
earlier probe of mine concluded this was unreachable because the queue has no INSERT policy — but
my hand-made row was inserted as the superuser, bypassing RLS. Re-probing through
`record_unmatched_payment_evidence` under `settlement_service`, which is what `webhook.ts` does,
proved it reachable. That self-correction is the reason it is a finding and not a rejected one.

**Fix:** both functions now require confirmed evidence — the request *and* the completion. The
detail page's completion form also requires it. Measured after: `refund_required` → 22023 "Provider
amount and currency are not verified"; a row forced into `refund_required` by root is still
refused at the completion door; a genuinely provider-confirmed charge still refunds normally.

### S2-072 F3 — the dashboard reported zero spending, always

`financeOverview` still filtered `status = 'recorded'`. S2-069 had replaced the status set with
`check (status in ('pending','approved','rejected','voided'))`, so no row could ever match, and the
metric degraded to a constant 0 with no error anywhere.

Measured on a school with one approved 125,000.00 expense dated today:

```
DAL as shipped (status = 'recorded')   0
DAL with status = 'approved'           125,000.00
```

Surfaced at `dashboards.tsx:232` as the sub-line of "collected this month". This is a regression
cycle 21 introduced and no test caught.

**Fix:** the query says `status = 'approved'`, and the test asserts both that the DAL contains no
`status = 'recorded'` and that a newly approved expense moves the same predicate.

### S2-072 F4 — the Void button could never work

The expenses page rendered "Void expense" for `status === 'approved'`. Every route to voiding an
approved expense was closed:

```
void_expense (what the button called)   55000 Only a pending expense can be decided
decide_expense(...,'voided')            55000 same
update ... status='voided'              42501 A approved expense is final
delete                                  42501
```

A mis-approved expense was permanent, and the UI advertised a correction that did not exist.

**Fix:** a real correction path. `void_approved_expense(p_expense, p_reason)` requires the new
permission `finance.void_approved_expense` — held by `school_owner` only, never by the approver or
the recorder — a written reason, an open month, and never the person who recorded the spend. The
transition `approved -> voided` is allowed by the guard, `voided_by`/`voided_at` are recorded, and
`expense.voided_after_approval` goes to the audit log with who approved and who corrected it.

The regression test then found a second way in that the audit had not probed: `authenticated`
holds column-level UPDATE on `(status, void_reason)`, so an owner could write
`update public.expenses set status='voided' ...` straight from the client. Measured: **ACCEPTED** —
no `voided_by`, no `voided_at`, no audit row, and no closed-period check, i.e. F1 re-opened through
another door. S2-072b fixes it: the guard refuses the transition unless a transaction-local token
that only `void_approved_expense` sets is present. Measured after: the hand-written UPDATE is
42501, the function still works.

### Evidence

| suite | cycle 21 | cycle 22 |
|---|---|---|
| db | 528 | **542** |
| unit | 266 | **266** |
| browser | 27 | 28 (spec added; runs in CI) |
| tsc / lint / build | clean | clean |

**Sabotage:** each fix was removed individually in the live database and the new suite re-run.
Removing the F1 period check, the F2 evidence check, the F4 guard token (both the 087 version and
the function-only form) and restoring F3's `'recorded'` each turned exactly the corresponding test
red; restoring the fix turned it green again. 14/14.

**Self-corrections:**
- probes 3/4/7 of the expense-edge script were inconclusive because a helper returned the whole
  result and fixtures silently produced `undefined`, whose downstream `P0002`s read like security
  refusals;
- F2 was first read as "unreachable" from a superuser-inserted row, then proven reachable through
  the real function;
- `close_financial_period` refuses a month that has not ended, so the F4 closed-month probe had to
  move to the previous month and reopen it — the first version of that test was wrong, not the code.

**Not verified:** production behaviour, real AzamPay traffic, real provider refunds, real tenants,
and the browser spec (Chromium cannot be downloaded in this sandbox; it runs in CI).
