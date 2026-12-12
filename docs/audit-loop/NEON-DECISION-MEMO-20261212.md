# Neon decision memo — what to approve, what to reject, and what the third-party report got wrong

**Date:** 2026-12-12 · **Branch:** `arena/d5b46d4e-…` · **Status of Section 1:** OPEN (still)

**What this memo is.** A second-party Neon inspection was reported to the owner (connection to
project `gentle-wave-01436184`, audit branch `br-crimson-art-banjkljd`). This memo checks that
report against the repository, separates what it proved from what it only asserted, records **three
defects it did not mention**, and gives the owner a decision list.

**Evidence vocabulary.** PASS / FAIL / BLOCKED / NOT VERIFIED / NOT APPLICABLE. Every claim below is
tagged with where it came from: `src: repo` (read from this checkout), `src: local-pg` (measured on
the disposable PostgreSQL 16.16 cluster this session uses), `src: report` (the third-party Neon
inspection — **not reproducible from this environment**).

---

## 1. Verified — the report's core claim is correct and it is the serious one

| claim | verdict | evidence |
|---|---|---|
| Neon is **53 migrations behind** master | **PASS (confirmed)** `src: repo` | 167 migration files exist; **exactly 53** sort after the reported last-applied `20261203000070_payment_allocation_cap_not_public.sql`. Last file: `20261209000001_bursar_sees_only_billed_students.sql`. No duplicate migration numbers. |
| local ledger is fully applied | `src: local-pg` | 167 applied. |

**Consequence — and it is bigger than the report says.** Every "Protected" verdict in its section 3
was measured against function bodies from **before** these 53 migrations. Among the absent ones are
`visible_student_scope()` (teacher scoping), `finance_scope()` (the exact function this branch's
Phase H suite exercises), exam-result scoping, report-card boundaries, refund/expense authorization,
financial-period controls and `bursar_sees_only_billed_students`. **A green tenant-isolation result
on that branch describes superseded authorization logic.** It is not evidence for master, and
"Section 1: PASS on Neon" cannot be claimed from it.

## 2. Finding A (`authenticated` can read/write `schema_migrations`) — real exposure, cause NOT in the repo

| check | result |
|---|---|
| any migration granting on `schema_migrations` | **none** `src: repo` — the only mention is a comment in `20261203000059` |
| grants on a database built purely from migrations | **only to `postgres`** `src: local-pg` — nothing to `authenticated` |
| a historical blanket grant in the last 400 commits | **none** `src: repo` |
| `reassert_runtime_login_grants()` | grants two **functions**, no tables |

**Verdict:** the exposure is real, but it is **environment drift, not shipped code**. Something
outside version control granted it — most plausibly a console action or a hand-run
`GRANT ALL ON ALL TABLES IN SCHEMA public`. A forward-only `REVOKE` fixes the symptom; **the origin
must be found or it returns on the next branch.**

## 3. Finding B (default privileges) — partially wrong as stated

`20260101000001_platform_foundation.sql` already contains:

```sql
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;
```

So "defaults grant future tables to the app" is **overstated**: the roles that matter are already
revoked. What is left is a **migration-owner alignment** question — default privileges are
**per-granting-role**, so a rule created by `neondb_owner` does not bind objects created by another
role. Testable only if the branch's owner matches Production's. Not exploitable today, as the report
itself notes (`app_runtime` lacks `USAGE` on `public`).

## 4. Numbers that do not reconcile — ask for the query, not the count

| quantity | report | this checkout | note |
|---|---|---|---|
| migration files | 167 | **167** | agrees |
| table count | 94 | **101** after 167 migrations | plausible: the branch is 53 behind |
| RLS enabled | "93/94" *and* "only `schema_migrations` lacks RLS" | 99/101, **2** without RLS (`schema_migrations`, `ops_scheduled_job_runs`) | **the report contradicts itself**; `ops_scheduled_job_runs` only exists after a missing migration |
| RLS on, no policy | 11 tables listed | **12**, same list plus `ops_scheduled_job_runs` | consistent once drift is allowed for |
| SECURITY DEFINER functions | 185 | 233 (282 non-extension functions) | unexplained |
| `authenticated`-callable SECDEF | not reported | **145** — reproduces the audit's number exactly | the audit's 145 is a **narrower** count than "all SECDEF" |
| PostgreSQL version | **17.12** | **16.16**; CI is `postgres:16`; 40 docs say PG 16 | **no version gate exists in any migration** |

None of these is fatal, but a count that cannot be reproduced is not evidence. The version mismatch
is the one to resolve first: this project has never been validated on 17.

## 5. Three defects the report did not find — all in **this repository**

### D-1 (High) — `verify:neon-runtime` tests the ledger with the wrong identity

`scripts/verify-neon-runtime-acl.mts` probes the migration ledger on `client`, which is connected
**as the runtime login** (default `authenticated`), and fails if the read succeeds:

```ts
ledgerApplied = (await client.query("select count(*)::int applied from public.schema_migrations")).rows[0].applied;
fail("migration_ledger_readable_by_runtime_login", `applied=${ledgerApplied}`);
```

The application never reads the ledger **as the login**. It switches: `SET LOCAL ROLE authenticated`.
So the check passes on the login and **cannot see Finding A** — which is exactly the report's own
observation ("the verification script should test access after switching to role `authenticated`, not
just inspect the original login"). **The report was right about this; the repository was wrong.** The
probe must run after `set local role authenticated`.

### D-2 (High) — the completeness threshold is a magic number that tolerates massive drift

```ts
if (ledgerApplied !== null && ledgerApplied < 45) fail("migration_ledger_incomplete", ...);
```

`45` against **167** migration files. This is why a branch 53 migrations behind could still return
`"status": "verified"` and `"migrationsApplied": 114`. The threshold has been stale for a long time
and nothing pinned it. The same weak assertion appears in
`tests/db/section1-acceptance.test.mjs`: `assert.ok(applied.length >= 45, ...)`.

**There is no guard anywhere that compares the applied ledger to the repository's migration files** —
searched `tests/db` and `scripts/`; the only ledger assertions are `>= 45` and a same-count check
inside a transaction. That is the root cause of the entire drift, and it predates the report.

### D-3 (Medium) — the runbook hard-codes the stale state

`docs/audit-loop/NEON-RUNTIME-EVIDENCE-RUNBOOK.md` says *"Expect `done: 114 migration(s) applied`"*
and its sample output shows `"rlsTables": 93`. Both are stale (repo: 167 files, 101 tables, 99 with
RLS). An operator following the runbook is **told to accept** a 53-migration-behind database as the
expected state. Note the report's "93/94" matches the runbook's stale sample almost exactly, which
raises the possibility that the branch state and the documentation were never independent of each
other.

### D-4 (Medium) — the supplied fingerprint is not reproducible under the repo's own derivation

`DATABASE_TARGET_FINGERPRINT` is defined as `sha256(endpoint + "\n" + port + "\n" + database)`, with
`-pooler` stripped (`src/lib/database-target.ts`). The hash offered — `2edaa834…7708` — **does not
reproduce** for `neondb` on port 5432 under any plausible endpoint shape for
`br-crimson-art-banjkljd` (`src: repo`, 6 shapes tried).

That matters because `verify:neon-runtime` **fails on a mismatched fingerprint**
(`target_expected_mismatch`) and requires one to be set at all. A wrong value turns a passed check
into a failed one. **Accept only a value produced by `npx tsx scripts/print-db-fingerprint.mts '<url>'`
in an operator shell** — not one computed by hand or by another assistant.

## 6. What this means for Section 1

Unchanged and now better documented: **Section 1 stays OPEN.** The Neon row was never "unverified
because nobody looked" — it is "unverified **and** the database is 53 migrations behind." A new
consequence worth its own line:

> If Production resembles this branch, Production is running authorization logic that master has
> replaced. That is a **deployment-drift risk**, separate from this audit, and it should be checked —
> but not by anyone making ad-hoc changes to Production.

## 7. Decisions recommended

**APPROVE:**

1. A **third isolated branch** off the audit branch (keeps the read-only branch as a pristine "before"
   snapshot).
2. Applying **all 53 migrations with the real runner** (`npm run migrate`) — never by splitting SQL
   files, which breaks transactionality and ledger accounting.
3. **Then** synthetic School A / School B fixtures and a re-run of the four risks **populated**.
4. Fixing A and B through **reviewed forward-only migrations**, each with a regression test that
   fails without it.
5. **D-1 … D-4 fixed in this repository**, on this branch, with tests (I can do all four).

**REJECT / HOLD:**

- Any write to the existing `main` branch.
- Any Production credential, env-var or `ALTER` change made by hand.
- The supplied fingerprint, until reproduced by the repository's own script.
- "Section 1: PASS on Neon" from the current evidence — the definitions are stale.

**CONDITIONS to attach to the approval:**

- Migrations run as an **operator/owner** connection, **never** `authenticated` — Finding A means the
  ledger itself is writable by the app role, so who wrote it must not be ambiguous. Confirm the ledger
  reads 167 afterwards, in order.
- Record the "before" fingerprint and a `pg_dump --schema-only` of both branches, so the upgrade is
  **diffable** rather than asserted.
- Run `npm run test:migrations` and `npm run test:migrations:populated` on a **PostgreSQL 17**
  container locally first. If the suite fails on 17, that is a finding the Neon branch would have
  hidden.
- Before trusting any privilege result: state **which role** each probe ran as. D-1 exists because a
  verifier silently tested the wrong identity for a long time.

## 8. Answers to send back

1. Print the exact `pg_proc` query behind "256 functions / 185 SECURITY DEFINER" — I reproduce 282 /
   233 non-extension here, and 145 for `authenticated`-callable, which is the number the audit uses.
2. Confirm whether the `pg_default_acl` rows were created by `neondb_owner` or another role, and
   whether that role is also the owner in Production.
3. Re-run the same inspection **after** the 53 migrations. If the counts move materially, the earlier
   metadata verdicts are void.
4. Produce `DATABASE_TARGET_FINGERPRINT` from `print-db-fingerprint.mts`, not by hand.
5. Say which role `schema_migrations` was readable as — `app_runtime`, `authenticated`, or both.
   Finding A only becomes the app-role exposure it is described as if `authenticated` (after
   `SET LOCAL ROLE`) can read it.

---

### Bottom line

The report is **useful and largely honest**: it correctly found that the database is far behind
master and that the ledger is over-exposed, and it refused to overclaim on pooled connections and
function bodies. Its two "findings" are one real exposure with an unstated cause and one overstated
claim. Its final question is the right question, in the wrong order — **fix the drift first, or every
authorization test on that branch measures the old code.**

Separately, this review found **four repository defects** the report did not mention, two of them
High, and one of those High defects (`D-2`) is the mechanism that allowed the drift to go unnoticed
in the first place.

---

## Addendum — fixes applied (R21 follow-up)

| id | what changed | test that fails without it |
|---|---|---|
| **D-1** | `verify:neon-runtime` now probes the ledger **twice**: as the runtime login, and as `authenticated` after `set local role authenticated`. Findings are named per identity (`migration_ledger_readable_by_app_role_authenticated`). | `migration-ledger-drift.test.mjs` → "the verifier probes the ledger as the APP ROLE". Verified by deleting the app-role probe: test fails. |
| **D-2** | `ledgerApplied < 45` replaced with a **name comparison** against `db/migrations` via the new shared module `scripts/lib/migration-ledger.mjs`. Emits `migration_ledger_drift` + one `migration_missing` per file, and reports `migrationsApplied` **and** `migrationsExpected`. With no operator connection it fails `ledger_drift_not_verifiable` rather than passing. The acceptance test compares names too. | `migration-ledger-drift.test.mjs`, 10 cases — including a reconstruction of the 114-of-167 database that the old `>= 45` accepted. Verified by reintroducing `>= 45`: test fails. |
| **D-3** | Runbook no longer says "expect 114"; it carries a ledger-drift command and a sample output with `null` placeholders instead of frozen counts. | The unit test asserts no executable `applied.length >= <n>` or `ledgerApplied < <n>` survives in either file (comments excluded). |
| **D-4** | Fingerprint handling unchanged in code — the defect is the **supplied value**, not the software. The repo's derivation is correct and already covered by `tests/unit/database-target*.test.mjs`. | Documented instead: the provided hash is not reproducible under the repo rule **or** 14 plausible alternative derivations (project+branch, branch, db, host shapes). |

### Correction to an earlier claim in this memo

Section 4 said "no version gate exists in any migration". More precisely: migrations contain no
version gate, **but the verifier does check** — `/^PostgreSQL 1[6-9]/`, so 16, 17, 18 and 19 are
accepted. The real gap is narrower and still stands: **the test suites have only ever run on
PostgreSQL 16** (CI service is `postgres:16`), so 17.12 is accepted by the verifier but unvalidated by
the migrations, triggers and functions. That is a test-matrix gap, not a missing check.
