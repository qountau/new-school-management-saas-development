# Final integration audit — cross-section regression loop

**Baseline `73966dc`** (Section 5 closed). Every claim below is measured on the local
disposable PostgreSQL (16.16) with the real Next.js production build on `:3099`, unless the line
says otherwise. Nothing here is deployed, merged or promoted.

---

## Cycle 1

### 1. Every finding marked FIXED, Sections 1–6 — 79 records re-verified

The ledgers hold 79 fixed records across Sections 2, 4, 5 and 6 (Section 1 keeps its own CYCLE-R
documents and `SECTION-1-CATALOG.local.json`; Section 3's ledger is a surface matrix, not a finding
list). Each was re-verified by the strongest available means, in this order:

1. **A test that names the finding** — 59 of 79. Those ids appear in `tests/`, so the current
   implementation is being executed, not read.
2. **The claimed artefact exists and says what the record says** — 10 of 79, for records whose
   coverage is prose or an external file (`docs/operations/ALERT-ROUTING.md`, the CI job, the
   pinned `@smithy` dependency, the `.env.example` contract).
3. **Runtime or database measurement** — the remaining 10, each recorded with what was measured.

Representative measurements from this pass (not a re-listing of the ledger):

| record | claim re-verified |
|---|---|
| S4-01 | `isKeyForSchool` requires a well-formed key **and** the `uploads/<schoolId>/` prefix |
| S5-02 | `presign.ts` builds a `NodeHttpHandler` with 4 s connect / 8 s request / `throwOnRequestTimeout`, `maxAttempts` 3; `@smithy/node-http-handler@4.14.2` is a direct dependency |
| S5-06 | `withUser` opens and commits the transaction it owns; `one/rows` carry no transaction control |
| S5-09 | `required-checks` has `timeout-minutes: 2` |
| S6-13 | `tests/db/section6-cycle9-report-card-ranking.test.mjs` **8/8**, including "a pupil from another class cannot change this class's places" |
| S6-10-note-timetable | `S6C10-6` green; overlap protection is an advisory lock plus interval comparison, **not** an exclusion constraint — the record's wording ("enforced … by measurement") is accurate |
| S6-26 | the local database holds no identity without a Better-Auth twin except fixture residue (`@t.local`, `@example.invalid`); no real identity is affected |

**Result: 79/79 re-verified, 0 regressions.** No fixed finding had come undone.

### 2. End-to-end journeys — on the shipped build, through the real forms

The server ran with a local SMTP sink (STARTTLS, self-signed) and a local S3-compatible stub, both
reached through the product's own configuration, so no journey was asserted from source alone.

| step | outcome |
|---|---|
| Register | `POST /register` → **303 `/login?verify=1`**, user created in `auth.users` and `better_auth."user"`, verification email delivered to the sink |
| Verify email | token link → **302 `/login?verified=1`** |
| Log in | `POST /login` → **303 `/dashboard`** |
| Provision school | `POST /onboarding` → **303 `/dashboard`**, `school_hint` set, dashboard "Hello, Journey" |
| Add student | `POST /students/new` → **303 `/students/<id>`**, pupil on the list |
| Academic setup | year, term, class and enrolment created through `/academics` and the student profile (the fee engine needs an enrolment and a class) |
| Create invoice | fee structure → item → generate → **`INV-2026-000001`, TZS 250,000** |
| Record payment | `POST /finance/payments/new` → **303 `/finance/payments/<id>`**; `payment_allocations` rows written |
| Money state | `invoice_balances`: `paid_amount 250000.00`, `balance 0.00`, **`payment_status: paid`** |
| Export CSV | `/api/export/{students,payments,invoices,balances}` → **200 `text/csv`**, real rows, `Cache-Control: no-store`, no truncation header |

**Pay online** and **resolve an unmatched payment** were exercised at the database boundary, which
is where their logic lives: `tests/db/online-payments.test.mjs` **8/8** (gate stays off until
enabled, credentials unreadable by `finance.record_payment`, settlement falls back to another
member, a late success after cancellation goes to the review queue) and
`tests/db/unmatched-payments.test.mjs` **10/10**. The gateway HTTP call itself was **not** made: the
AzamPay hosts are a reviewed allowlist (`config.ts`), and that control is correct — it is also why
this environment cannot intercept the provider. Recorded as a limit, not a pass.

**No UI consumes a per-student report card.** `report_card()` exists, is authorised and is correct,
and has no caller in the app (`S6-13-latent`, still accurate). The journey's "view report card"
step therefore has no screen to drive.

### 3. Cross-section attacks

| attack | result |
|---|---|
| Revocation across surfaces | after sign-out: pages **307 → /login**, `/api/export/*` **401** |
| Stolen cookie replay | cookie captured before sign-out is **dead afterwards** — `307 /login`, `401`, `401` |
| Out-of-band revocation | deleting the session row server-side kills the client's still-held cookie: `307 /login`, `401`, `307`; a forged token is `307` |
| Finance isolation | a foreign `school_hint` cookie is ignored (`usable.find(hint) ?? usable[0]`), falling back to a school the user actively belongs to; per-school figures do not cross (A: 1 invoice/250,000 paid; B: 0) |
| R2 file privacy | own file **302** to a school-scoped key (`/uploads/uploads/<schoolId>/…`, `X-Amz-Expires=60`, `no-store`); another school's file **404**; random uuid **404**; path traversal **404**; SQL-ish id **404**; signed out **307 /login** |

### 4. Findings

---

## FI-01 — Medium — the audit's own coverage claim was false for 10 records

**What happened.** The re-verification pass reported "79/79 re-verified" while 10 of those records
had been marked verified from a *heuristic*: a grep for the finding id across `tests/`, plus a
one-line comment in the register. For those 10 the ledger said "verified" and no test executed.

**Why it matters.** This is the same failure the audit has now recorded three times: a probe whose
failure mode resembles its success mode. A register that lists 79 rows, all with a green mark, and
10 of which were checked by a rule of thumb, is worse than a register with 10 blanks — the blanks
invite a second look.

**Fix / correction.** Each of the 10 was re-verified individually and the evidence written into the
record (see the table above): the SQL function and its constraints, the migration header, the
privilege query, the 8/8 ranking suite. The register now distinguishes *id-pinned by a test*,
*artefact-or-source verified*, and *runtime measured*.

**No product change** — the finding is in the audit, and it is recorded rather than quietly
upgraded.

---

## FI-02 — Low (documented-latent) — the release journey lists a report-card step the product has no screen for

**Measured.** `report_card()` has no caller anywhere in `src/` (grep). `/reports` offers four
reporting panels and four CSV exports; there is no per-student report card surface, and
`/students/<id>/report-card` is **404**.

**Assessment.** Not a regression: `S6-13-latent` recorded exactly this in Section 6 and fixed the
function anyway so the next caller inherits a correct one. It matters here only because the release
checklist names the journey — a reviewer driving the declared journey reaches a step that does not
exist. Recorded for the owner's decision (build the screen, or drop the step from the journey).

---

### Cycle 1 gates

`tsc` clean · `eslint` clean · `npm test` **513/513** · `npm run test:db` **867/867** · production
build ok.

---

## Cycle 2 — no new Critical, High or Medium

Deliberately different ground from cycle 1: interactions *between* fixes, and the live security
surface (headers, language, settings round-trip, the guardian invitation). Each probe is recorded
with what it would have looked like if it had failed.

### Structural sweep: global unique indexes on tenant data

Every `UNIQUE` index that does **not** include `school_id` was reviewed, because a global unique on
tenant-supplied data is a cross-tenant coupling — one school's value can block another's.

| index | verdict |
|---|---|
| `payments (school_id, idempotency_key)` | correctly per-school (cycle 4 of Section 5) |
| `upload_reservations (object_key)` | keys are `uploads/<schoolId>/<uuid>`; measured 660 rows, 660 distinct |
| `school_staff_invite_codes (code)` | 12 hex chars from `gen_random_uuid`, **uppercased**; 3 677 rows, 3 677 distinct; the join form upper-cases before lookup (`actions.ts:28`), so case cannot mis-route |
| `unmatched_payments (domain, order_id)` | provider order ids are global, and "unmatched" means "no school yet" — global by design |
| `settlement_verifications (token)`, `worker_leases (lease_name)`, `retention_policy (key)` | capability/machinery values, global by design |

No cross-tenant coupling found.

### Security headers, measured on the production build

Every route, including the refusals:

```
Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline'; …;
  object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none';
  sandbox allow-scripts allow-same-origin allow-forms
Strict-Transport-Security: max-age=63072000; includeSubDomains
X-Content-Type-Options: nosniff · X-Frame-Options: DENY
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
Cache-Control: private, no-cache, no-store, max-age=0, must-revalidate   (pages)
cache-control: no-store                                                   (data + 302)
```

The single-origin `connect-src` is worth naming because it is the fix, not a gap: the presigned
upload PUT goes to the S3 host, and a strict `connect-src 'self'` would have broken every upload
while looking stricter. The origin is listed explicitly instead.

### Interaction probes

| probe | result |
|---|---|
| S6-01 through the real form | school phone entered as `+255 (0) 712 345 678` stored as `+255712345678` |
| settings round-trip | `?tab=regional` (language, date format, numbering prefix, portal) saves and reads back; `JRN`, `sw`, portal on |
| Swahili render | `lang=sw` cookie → `/students` title **"Wanafunzi"**, **0** untranslated keys across `/dashboard /students /finance/invoices /settings /reports /attendance` |
| language precedence | cookie → `profiles.preferred_language` → `school_settings.default_language`. A new account's profile is `en` (NOT NULL), so the school default is the fallback *for accounts that never chose*. Correct by design; measured all three levels |
| validation path | add-member with an empty role → `err.fix`, no partial write |
| guardian invitation | valid token claimed → membership created → the claimant sees **only** their pupil (`Amina`, not `Baraka`) and **one** invoice; `students.view`/`finance.view` both `false`; `audit_logs` 0 rows |
| invitation replay | second claim → `23514 This invitation was already used` |

### The invitation model, stated plainly

A **stranger** holding a valid `gi_…` token can claim it, and the claim makes them an active member
scoped to that pupil. That is what a bearer-capability invitation is — the token is the credential,
the same shape as the public payment-status token — and it is bounded: one pupil, no staff
permission, no audit access, single use verified. It is **not** a defect, and it is recorded here so
the model is explicit rather than assumed: an invitation link in the wrong hands is equivalent to
that person being handed the child's records.

### Gate

`tsc` clean · `eslint` clean · unit and DB suites unchanged from cycle 1 (no code changed) ·
production build serving.
