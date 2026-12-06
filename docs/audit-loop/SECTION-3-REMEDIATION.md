# Section 3 — remediation cycle (F1 · F2 · F3 · F4 · hardening)

**Date:** 2026-12-03
**Branch:** `arena/d5b46d4e-new-school-management-saas-dev` (base `79a5f712`; content-identical to `master` at `13bde11`)
**Trigger:** the Section 3 audit returned **NO-GO** with four confirmed findings. This cycle fixes
all four, hardens the two inputs the audit had flagged as *needs validation*, and proves every
fix with a regression test that fails when the fix is removed.
**Verdict requested:** GO/NO-GO for Section 3. **This document does not issue it** — it records
measured evidence and leaves the verdict to the reviewer (the hunter did not verify its own work).

---

## 1. Summary

| # | Finding | Fix | Regression tests | Sabotage measured |
| --- | --- | --- | --- | --- |
| F1 | `getPlatformOrderView` read `platform_checkout_orders` on the raw pool | `SECURITY DEFINER` `public.public_platform_order(text)`; the raw table stays ungranted | 9 (DB reachability) + 6 (DB behaviour) | before `42501`, after OK |
| F1b | **New, found while fixing F1:** `getGatewaySecrets` read `payment_gateways` on the raw pool | moved into `withUser()`; RLS `settings.manage` decides | 1 (DB behaviour) | before `42501`, after OK |
| F2 | the migration runner accepted any login outside a five-name deny-list | allow-list on role attributes, evaluated in preflight before any DDL | 5 (unit) + runtime measurement | before 40 files applied then `42501`, after 0 files and a clear refusal |
| F3 | `kind in EXPORTS` accepted `toString`, `constructor`, `__proto__`, … | `Object.hasOwn(EXPORTS, kind)` | 3 (unit) + 2 (request) | before `TypeError`/500, after 404 |
| F4 | `SORTS[req.sort]` resolved through `Object.prototype` | `Object.hasOwn(SORTS, …)` | 3 (unit) + 2 (request) | before `42601 syntax error at or near "toString"`, after correct ordering |
| H1 | the upload-intent MAC reused `BETTER_AUTH_SECRET` | dedicated `UPLOAD_INTENT_SECRET`, no fallback, fail-closed `55000` | 1 (unit) + 1 (storage) | before accepted, after refused |
| H2 | `confirmUpload` silently trusted a provider that returned no checksum | the digest is now required; a missing one fails verification and removes the object | 2 (storage) | before accepted, after refused |

Full suite, on a database migrated from scratch by the new migration set (132 migrations):

| Suite | Result |
| --- | --- |
| `npm test` (unit) | **280 / 280** |
| `tests/db/*.test.mjs` | **561 / 561** (run twice, back to back, to prove the new seeds do not leak) |
| `npm run test:storage` | **12 / 12** |
| `npm run test:auth` | **13 / 13** |
| `npm run test:migrations` | PASS — 39 base + 93 upgrade, idempotent re-run |
| `npm run test:migrations:populated` | PASS — 2 scenarios, 13 row classes preserved, 8 invariants |
| `npm run check:rls` | PASS |
| `npm run audit:rls` | PASS — no application write depends on bypassing RLS |
| `npm run typecheck` / `npm run lint` | PASS |
| `npm run build` | PASS |

---

## 2. How to reproduce

```bash
# disposable loopback PostgreSQL 16.16, CI-equivalent logins
export DATABASE_URL='postgres://postgres@127.0.0.1:55432/s24fresh'
export DATABASE_URL_UNPOOLED="$DATABASE_URL"
export RUNTIME_DATABASE_URL='postgres://shuledesk_app_test:x-only@127.0.0.1:55432/s24fresh'
export AUTH_DATABASE_URL='postgres://better_auth_runtime:x-only@127.0.0.1:55432/s24fresh'
export DB_APP_ROLE=authenticated APP_URL='https://example.invalid'
export BETTER_AUTH_SECRET="$(
  printf 'a%.0s' {1..40}
)" UPLOAD_INTENT_SECRET="$(
  printf 'u%.0s' {1..40}
)"

npm run migrate                     # 132 migrations, including 20261203000088
npm run db:provision-runtime        # creates/repairs the NOINHERIT runtime login

npx tsx --test tests/db/platform-order-reachability.test.mjs    # F1 grants        (9)
npx tsx --import ./tests/db/session-timezone.mjs \
  --test tests/db/section3-platform-order-lookup.test.mjs       # F1 behaviour     (6)
npx tsx --import ./tests/db/session-timezone.mjs \
  --test tests/db/section3-request-paths.test.mjs               # F3/F4 behaviour  (4)
npx tsx --test tests/unit/section3-prototype-and-owner-gates.test.mjs  # F2/F3/F4/H1 (14)
npm run test:storage                # H1/H2                                (12)
```

Two local-environment notes, both pre-existing and unrelated to these fixes:
`tests/db/sms-dispatch-revocation-app.test.mjs` requires the runtime login to be named
`shuledesk_app_test` and to target the same server as `DATABASE_URL`; and `tests/auth/*` needs
`APP_URL` to be the origin the suite itself sends (`https://example.invalid`) because Better Auth
rejects a mismatched `Origin` with 403. Neither is a defect in the product.

---

## 3. F1 — platform payment capability reads (Medium, confirmed)

### Defect

`src/lib/payments/platform-order-view.ts` selected from `public.platform_checkout_orders` on the
shared pool. The pool authenticates as the NOINHERIT runtime login whose provisioned contract is
**zero direct table grants**, so the read could only succeed if the login had been granted a
tenant table — exactly what `scripts/provision-runtime-role.mjs` is designed to prevent.

Measured on a fresh database with a freshly provisioned login:

```
as verify_runtime:  select … from public.platform_checkout_orders where public_token = $1   -> 42501
SET LOCAL ROLE authenticated:                                                              -> OK, 1 row
```

Consequence: `GET /api/payments/platform/status/<token>`, `POST /api/payments/platform/poll-status`
and the provider webhook's own order lookup failed on every correctly provisioned deployment.

### Fix

New migration `db/migrations/20261203000088_platform_order_capability_reads.sql`:

* `public.public_platform_order(text)` — `SECURITY DEFINER`, `search_path = ''`, `stable`,
  allow-listed `jsonb` projection, granted to `authenticated` (mirroring `public_gateway_order`)
  and to the runtime logins, never to `anon`.
* `public.platform_order_by_reference(text)` — the webhook's four fields plus status, granted to
  the runtime logins only (no tenant-facing path needs it).
* Neither function references `api_key`, `api_secret`, `webhook_secret` or `secret_key` — asserted
  by reading `pg_proc.prosrc`, not by trusting the comment.
* `reassert_runtime_login_grants()` re-created to grant the two new functions **and revoke**
  `gateway_order_config` from the runtime login, so provisioning order cannot resurrect the old
  grant.

`getPlatformOrderView` now calls the function; `getPlatformOrderByReference` was added and the
webhook route uses it (the `pool` import is gone from the route).

### Second instance, found while fixing (disclosed)

`getGatewaySecrets(schoolId)` in `src/lib/payments/gateway.ts` also read `payment_gateways` on the
raw pool — the same defect, and the reason `gateway_order_config` had been granted to the runtime
login in the first place. Measured: `select … from public.payment_gateways` as the runtime login
is `42501`, so the "collect payment" action failed for every school too. It now runs inside
`withUser(userId, …)`, and the RLS policy `has_permission(school_id, 'settings.manage')` decides
visibility. Both call sites pass `ctx.userId`. The now-unused `gateway_order_config` grant on the
runtime login was revoked.

### Sabotage

| State | Observation |
| --- | --- |
| fix reverted (raw-pool read restored) | `not ok 1 … error: 'permission denied for table platform_checkout_orders' code: '42501'`, 4 of 6 behaviour tests fail |
| `getGatewaySecrets` reverted | `not ok 5 … error: 'permission denied for table payment_gateways' code: '42501'` |
| restored | 6 / 6 and 9 / 9 green |

---

## 4. F2 — migration runner owner gate (Medium, confirmed)

### Defect

The preflight refused a five-name deny-list and accepted every other login. Measured on a
disposable cluster with `migration_operator` (`nosuperuser`, `nocreaterole`): the guard passed,
**40 of 131 migrations committed**, and the run died on
`permission denied to grant role "settlement_service"` (42501), leaving a half-migrated database
that the next run silently resumes from.

### Fix

`scripts/lib/migrate.mjs` now evaluates an allow-list on role **attributes** inside the preflight,
before `pg_advisory_lock`, before `create table schema_migrations`, before the first migration.

The rule required correcting during this cycle: my first version accepted `rolsuper || rolcreaterole`.
A second measurement killed that — a `CREATEROLE` login that owns the database still fails at
**40 / 132** with the same 42501, because the worker roles are cluster-wide and owned by another
role; `createrole_self_grant='set'` does not change it. The gate is therefore **SUPERUSER only**,
plus a name deny-list so an application or worker role can never run DDL even if it were
misconfigured with SUPERUSER.

| Login | Before | After |
| --- | --- | --- |
| `postgres` (SUPERUSER) | 131/131 applied | 132/132 applied |
| `migration_operator` (neither) | **40 applied, then 42501** | 0 applied, `Not an authorized migration owner: …`, exit 1 |
| `s24_mig_owner` (CREATEROLE, owns the DB) | **40 applied, then 42501** | 0 applied, refused |
| `sms_service` (worker role) | accepted | refused by name |

---

## 5. F3 and F4 — prototype lookups (Low, confirmed)

**F3** `src/app/api/export/[kind]/route.ts`: `kind in EXPORTS` walked the prototype chain, so
`toString`, `constructor`, `__proto__`, `hasOwnProperty`, `valueOf` and `isPrototypeOf` passed the
404 guard and then threw on the dereference — a 500 for a signed-in user who mistyped a URL. Now
`Object.hasOwn(EXPORTS, kind)` returns 404. Measured through the real route handler with the
session boundary doubled: reverted → `Cannot read properties of undefined (reading 'some')`
(500); fixed → 404 for all six names, and a declared kind still produces a CSV containing the
seeded students.

**F4** `src/dal/students.ts`: `SORTS[f.sort ?? "name"]` resolved inherited keys, so
`?sort=toString` interpolated `function toString() { [native code] }` into `ORDER BY`. Measured
through the real DAL against the database: reverted → Postgres `42601 syntax error at or near
"toString"` (a 500 for a staff member's own list); fixed → the default ordering, and every
declared key plus a junk key falls back correctly. `__proto__` is the one prototype name that
emits `[object Object]` rather than function source; it is covered by its own assertion, and it
still failed before the fix.

---

## 6. Hardening (H1, H2) — the two "needs validation" inputs

**H1 — dedicated upload-intent key.** `src/dal/files.ts` signed upload intents with
`BETTER_AUTH_SECRET`, so one key authorised two trust boundaries. Now `UPLOAD_INTENT_SECRET`
(≥ 32 characters, no fallback): unset means uploads are refused with `Server is not configured`
(`55000`) rather than signed with the session key. Documented in `.env.example`, `README.md`,
`docs/FRESH-START.md`, `docs/R2-SETUP.md`; supplied in all three CI jobs; reported by
`/api/health` as part of `runtime_configuration`; asserted by the environment contract test.

**H2 — checksum is no longer optional.** `confirmUpload` used to treat `checksumSha256 === null`
as a pass, leaving only length and content-type as bindings. It now requires the digest: a
provider that returns none, or returns a different one, fails verification, the object is removed
and the reservation released. `tests/storage/s3-test-server.mjs` gained
`reportChecksum` (default **true**) so the normal suite exercises the flow a real bucket must
support, and a second fixture with `reportChecksum: false` proves the fail-closed path. The
positive branch of the test server now echoes `x-amz-checksum-sha256` from the PUT.

> **Update 2026-12-03 — H2 was relaxed after the owner measured R2.** A `HEAD` on a real R2 object
> returned `ChecksumSHA256` absent: R2 supports checksums for multipart/composite uploads only, not
> full-object SHA-256 on `HeadObject`. A hard requirement would therefore have broken every document
> upload in production, so `confirmUpload` now **accepts a missing digest and logs a warning**
> (`[files] upload confirmed without a provider checksum on HEAD`); a digest that *is* returned must
> still match, and a mismatch still removes the object.
>
> The integrity binding was never the read-back: the approved SHA-256 is signed into the presigned
> PUT (`ChecksumSHA256` → `x-amz-checksum-sha256`) and R2 refuses bytes that do not hash to it —
> asserted by `npm run r2:selftest`. What H2 originally added was a second confirmation; what the
> relaxation removes is that second confirmation, not the binding. The relaxation is covered by two
> storage tests (absent → recorded + warned; present-but-wrong → removed), both sabotage-proven.
> The R2 limitation is documented in `docs/R2-SETUP.md` §Integrity.

---

## 7. Files changed

| File | Change |
| --- | --- |
| `db/migrations/20261203000088_platform_order_capability_reads.sql` | **new** — F1 capability functions, revoke, re-assertion |
| `src/lib/payments/platform-order-view.ts` | F1 — function calls, narrowed webhook type |
| `src/app/api/payments/platform/webhook/route.ts` | F1 — no raw-pool read |
| `src/lib/payments/gateway.ts`, `src/app/(app)/finance/payments/online/actions.ts` | F1b — `withUser` + `userId` |
| `scripts/lib/migrate.mjs` | F2 — attribute allow-list gate |
| `scripts/provision-runtime-role.mjs` | F1 — comment/contract updated |
| `src/app/api/export/[kind]/route.ts` | F3 |
| `src/dal/students.ts` | F4 |
| `src/dal/files.ts` | H1, H2 |
| `src/app/api/health/route.ts` | H1 — readiness contract |
| `.env.example`, `README.md`, `docs/FRESH-START.md`, `docs/R2-SETUP.md`, `.github/workflows/ci.yml` | H1 documentation and supply |
| `tests/db/platform-order-reachability.test.mjs` | **new** — 9 tests |
| `tests/db/section3-platform-order-lookup.test.mjs` | **new** — 6 tests |
| `tests/db/section3-request-paths.test.mjs` | **new** — 4 tests |
| `tests/unit/section3-prototype-and-owner-gates.test.mjs` | **new** — 14 tests |
| `tests/db/public-payment-reachability.test.mjs` | updated — the runtime login must now get 42501 |
| `tests/storage/files-storage.test.mjs`, `tests/storage/s3-test-server.mjs` | H1, H2 |
| `tests/unit/environment-contract.test.mjs` | H1 |

---

## 8. Self-corrections in this cycle

1. **The F2 allow-rule was too loose at first** (`rolsuper || rolcreaterole`). A second measured
   run showed a `CREATEROLE` database owner still fails 40 files in. The rule and its tests were
   corrected to SUPERUSER-only, and the reason is now recorded in the code.
2. **My first sabotage of F2 proved nothing** — the reverted guard hit `permission denied for
   schema public` before reaching the real defect. It was redone on a database the login owns,
   reproducing the original **40 applied then 42501**.
3. **My first sabotage of F1b failed for the wrong reason** (`pool is not defined`); it was
   redone with the import restored, producing the genuine `42501`.
4. **Both new DB suites leaked committed seed rows.** A leftover pending platform order was
   picked up by the settlement worker's claim and broke
   `tests/db/runtime-role-contract.test.mjs`, and my "cleanup" left `next_check_at` due, which
   broke `tests/db/platform-settlement.test.mjs`. Fixed by clearing `next_check_at` and closing
   the seed schools, not by relaxing those tests. The full DB suite then ran green twice.
5. **My first cleanup of the leaked seeds silently did nothing.** The statements were issued in
   a loop whose parameter binding was wrong and every error was swallowed, which is why 13
   pending orders were still visible afterwards. Only after querying the table directly did the
   real state appear; the fix was then verified by counting eligible rows (0).

---

## 9. Still open

* **R2 checksum behaviour** — see §6. Requires the real bucket.
* **`sec3/auth-ratelimit-shared-bucket-behind-untrusted-xff`** (needs validation) and
  **`sec3/upload-checksum-not-returned-by-provider`** (needs validation): the second is now
  addressed by H2 *in code*, but its provider half remains unverified as above.
* **Older open question, still unanswered since cycle 22:** may a second holder void an approved
  expense? `finance.void_approved_expense` is owner-only and can deadlock a school that has lost
  its owner. No product decision has been recorded, and nothing was changed.
