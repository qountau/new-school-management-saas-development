# Hand-off: finish the Neon verification (Phases A–G of Section 1)

**Written for:** whoever has Neon access — a human operator or another assistant with a Neon
integration. **Written by:** the repository agent that cannot reach Neon.
**Date:** 2026-12-12 · **Branch:** `arena/d5b46d4e-…` (PR #79) · **Section 1 status: OPEN.**

Read this whole page before touching the database. Three of the traps below have already caught
someone once.

---

## 0. Ground rules — do not skip

1. **Never touch the `main` branch of project `gentle-wave-01436184`.** All work happens on a branch.
2. **Never apply a migration as `authenticated`.** Use the owner/operator connection. The app role can
   read and write `schema_migrations` on this project (finding A), so who wrote the ledger must never
   be ambiguous.
3. **Never split a `.sql` file into statements.** Use `npm run migrate`. The runner wraps each
   migration in a transaction and records it in `schema_migrations`; splitting breaks both.
4. **Never put a connection string in a file, a commit, a log or a chat message.** Report only host,
   project ID, branch ID, database name and role name.
5. **Never let `verify:neon-runtime` report `verified` when the ledger is incomplete.** It now fails
   closed; do not "fix" that by relaxing it.
6. Do not change Production. This is a non-production branch audit.

---

## 1. What is already done (do not redo)

| item | state |
|---|---|
| Connection to Neon | **done by the owner's assistant** — project, branch and role metadata established |
| Read-only audit branch | exists: `audit-section1-readonly-20261212` / `br-crimson-art-banjkljd`, **53 migrations behind** |
| Four repository defects (D-1…D-4) | **fixed in this branch** — ledger probe identity, drift check, runbook, fingerprint |
| Local PostgreSQL 16 baseline | `test:db` **973/973**, `test:migrations` green, unit 580/580 |
| Phase H DAL matrix | 6 executed cases, falsified by sabotage (PR #79) |

## 2. The one fact that governs everything

The audit branch is **53 migrations behind master**: `167` files in `db/migrations`, `114` applied.
Every "Protected" verdict measured on that branch describes **pre-fix authorization logic**, because
these were still missing:

- `visible_student_scope()` / teacher scoping (`20261203000137`)
- `finance_scope()` — the function the Phase H suite exercises (`20261209000001`)
- exam-result and marks scoping (`20261203000099`, `…100102`)
- report-card boundaries (`20261206000001`, `20261203000134`)
- refund/expense authorization (`20261203000071`, `…84`, `…86`, `…87`)
- financial periods and closed-period gates (`20261203000075`, `…76`)
- retention and purge (`20261203000097`, `20261203000101`)

**Nothing measured before those are applied counts as evidence.**

---

## 3. Phase A — confirm the target (5 gates, else STOP)

Record these and compare against the owner's earlier report:

```sql
select version();                          -- expect PostgreSQL 17.12
select current_user, session_user;
select current_database();
select count(*) from public.schema_migrations;   -- expect 114 on the stale branch
select (select count(*) from public.schools) schools,
       (select count(*) from public.students) students,
       (select count(*) from public.school_memberships) memberships,
       (select count(*) from public.roles) roles;
```

**Gate, all five required:** project ID `gentle-wave-01436184`; a branch ID that is **not** the
default `main` branch; database `neondb`; a non-production branch; and the counts above.

If any gate fails, **stop and report**. Do not proceed on a name.

---

## 4. Phase B — two connections, never confused

```bash
# Operator: direct host, NO "-pooler" in it. Migrations, provisioning, ledger reads.
export DATABASE_URL_UNPOOLED='postgres://<owner>:<pw>@<branch>.<region>.aws.neon.tech/neondb?sslmode=verify-full'
# Runtime: pooled host, WITH "-pooler". Role verification and Phase F pool testing only.
export RUNTIME_DATABASE_URL='postgres://<runtime_login>:<pw>@<branch>-pooler.<region>.aws.neon.tech/neondb?sslmode=verify-full'
export DATABASE_TARGET_FINGERPRINT="$(npx tsx scripts/print-db-fingerprint.mts "$DATABASE_URL_UNPOOLED")"
```

**Never hand-compute the fingerprint.** D-4: the value supplied earlier
(`2edaa834…7708`) is not reproducible under `src/lib/database-target.ts` or 14 plausible alternative
derivations. `verify:neon-runtime` fails with `target_expected_mismatch` on a wrong value, which looks
exactly like a failed security check. Generate it with the script, above.

---

## 5. Phase C — create the working branch and apply the migrations

```bash
# 5.1 Third branch, child of the audit branch. Keep the read-only branch as the "before" snapshot.
DATABASE_URL_UNPOOLED=... npm run migrate -- --check        # if supported; otherwise skip
# Create the branch in the Neon console or CLI, then point the URLs at it.
```

**Before migrating, snapshot the "before" state** so the upgrade is diffable, not asserted:

```bash
pg_dump --schema-only --no-owner --no-privileges "$DATABASE_URL_UNPOOLED" > before-schema.sql
```

**Apply with the runner, as the operator:**

```bash
DATABASE_URL_UNPOOLED=... npm run migrate
```

**Verify the ledger by NAME, not by count** (this is the D-2 fix, and it is the check that matters):

```bash
node -e '
  import("./scripts/lib/migration-ledger.mjs").then(async ({compareLedger, describeDrift}) => {
    const {default: pg} = await import("pg");
    const c = new pg.Client({connectionString: process.env.DATABASE_URL_UNPOOLED});
    await c.connect();
    const names = (await c.query("select name from public.schema_migrations")).rows.map(r => r.name);
    await c.end();
    const d = compareLedger(names);
    console.log(describeDrift(d));
    process.exit(d.complete ? 0 : 1);
  });'
```

Then `pg_dump --schema-only` again and diff against `before-schema.sql`.

**Expected:** `complete: true`, `applied=167 expected=167`. On the stale branch you would see
`applied=114 expected=167 missing=53(...)` — verified locally, and the old `>= 45` check passed that.

**PostgreSQL 17 warning.** CI only ever runs `postgres:16`. The verifier *accepts* 16–19, but the
migrations, triggers and functions have never been executed on 17. Before trusting a Neon-17 result,
run locally first:

```bash
docker run -e POSTGRES_PASSWORD=postgres -p 5433:5432 postgres:17
DATABASE_URL='postgres://postgres:postgres@127.0.0.1:5433/verify17' npm run migrate
DATABASE_URL='postgres://postgres:postgres@127.0.0.1:5433/verify17' npm run test:migrations
```

If 17 fails, that is a finding, and a Neon branch would have hidden it.

---

## 6. Phase D — roles, RLS and SECURITY DEFINER (the reason this cannot be done locally)

### 6.1 The runtime login contract

```sql
select r.rolname, r.rolcanlogin, r.rolsuper, r.rolinherit, r.rolbypassrls,
       r.rolcreaterole, r.rolcreatedb, r.rolreplication
from pg_roles r where r.rolname = current_user;

select p.rolname, m.set_option, m.inherit_option, m.admin_option
from pg_auth_members m join pg_roles p on p.oid = m.roleid
where m.member = (select oid from pg_roles where rolname = current_user);
```

**PASS requires:** `rolsuper=f`, `rolbypassrls=f`, `rolinherit=f`, `rolcreaterole=f`,
`rolcreatedb=f`, `rolreplication=f`, and exactly four memberships — `authenticated`,
`maintenance_service`, `settlement_service`, `sms_service` — each with `set_option=t`,
`inherit_option=f`, `admin_option=f`. No others. `npm run db:provision-runtime` creates this
idempotently; its source of truth is `DOCUMENTED_ROLES` in `scripts/provision-runtime-role.mjs`.

Also prove the login **cannot** escalate:

```sql
set role neondb_owner;   -- must fail: 42501 permission denied
set role cloud_admin;    -- must fail
```

### 6.2 RLS on every tenant table

```sql
select c.relname, c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) owner
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity;
```

Expected on a complete branch: only `schema_migrations` and `ops_scheduled_job_runs` lack RLS
(measured locally: 101 tables, 99 with RLS, 11 FORCE). Then, for every table with RLS, confirm a
policy exists per command:

```sql
select tablename, cmd, count(*) from pg_policies
where schemaname = 'public' group by 1,2 order by 1,2;
```

The 12 tables with RLS and **no** policy are deny-all by design — list them and confirm each one is
reached only through a `SECURITY DEFINER` function (`platform_admins`, `worker_leases`,
`retention_runs`, `storage_cleanup_*`, `sms_monthly_usage`, `school_plan_usage`, …). A deny-all table
with no definer function behind it is a broken feature, not a security win.

### 6.3 The 145-function audit

Locally the count is **145** `SECURITY DEFINER` functions callable by `authenticated` (282
non-extension `public` functions, 233 SECURITY DEFINER). If Neon reports a materially different
number after the 53 migrations, **that is a finding** — the earlier report's "256 / 185" does not
reconcile and its query was never shown.

```bash
DATABASE_URL_UNPOOLED=... node scripts/audit-rpc-scope.mjs     # expect: UNEXPLAINED 0
DATABASE_URL_UNPOOLED=... npm run check:rls                    # expect: RLS check passed
DATABASE_URL_UNPOOLED=... npm run audit:rls                    # write-policy coverage
```

For each of the 145, the review must establish: who owns it, whether `PUBLIC` can execute
(`revoke all ... from public` is the pattern used throughout), `search_path` is `''`, and the body
binds the tenant to `auth.uid()` / the school parameter rather than trusting the caller. **Owning
`SECURITY DEFINER` does not make a function safe** — the body is the thing.

---

## 7. Phase E — the six documented commands

Run each and record **command → identity → result → exit code → raw output**, marked
PASS/FAIL/BLOCKED. A script that merely *started* is not a pass.

| # | command | identity | expected |
|---|---|---|---|
| 1 | `npm run migrate` | operator | 167 applied |
| 2 | `npx tsx scripts/print-db-fingerprint.mts "$DATABASE_URL_UNPOOLED"` | operator | 64-hex, matches `DATABASE_TARGET_FINGERPRINT` |
| 3 | `node scripts/audit-rpc-scope.mjs` | operator | `UNEXPLAINED: 0` |
| 4 | `npm run check:rls` | operator | `RLS check passed` |
| 5 | `pg_auth_members` query in §6.1 | operator | the table in §6.1 |
| 6 | `DATABASE_URL=$RUNTIME_DATABASE_URL npm run runtime:preflight` and `npm run auth:preflight` | runtime login | PASS |

Then the one that ties it together:

```bash
DATABASE_URL_UNPOOLED=... RUNTIME_DATABASE_URL=... DATABASE_TARGET_FINGERPRINT=... \
  npm run verify:neon-runtime
```

**Expect `"status": "verified"` with `migrationsApplied == migrationsExpected`.** If it reports
`migration_ledger_drift`, `migration_missing`, `migration_ledger_readable_by_app_role_authenticated`
or `ledger_drift_not_verifiable`, that is a **FAIL** — record it, do not relax the check.

---

## 8. Phase F — the runtime role through the real path, and pooling

**The report could not certify this** because the project had connection pooling disabled. Phase F
needs a pooled connection, so enable it on the audit branch (not Production) first.

1. Connect with `RUNTIME_DATABASE_URL` (pooled host) and confirm `current_user` is the restricted
   login, not an owner.
2. Confirm tenant context is unforgeable: as user A, `set_config('request.jwt.claim.sub', <B's id>,
   true)` must **not** widen access. Positive test: A sees A's school. Negative: A never sees B's
   rows for any table in the sweep.
3. **Pool reuse cannot leak context.** Open two concurrent logical requests on the same pool, each
   setting its own `request.jwt.claim.sub` inside its own transaction, and assert neither sees the
   other's tenant rows; then run a third request on a recycled connection and assert it starts clean.
   This is the check the project is currently missing entirely, and it is the one that matters for a
   pooled deployment.
4. `begin read only` guard: confirm any write attempt on this connection fails.

---

## 9. Phase G — populated, two-school authorization

Create **synthetic** fixtures on the working branch only — School A and School B, one teacher, one
bursar, one owner, one guardian each, invoices, payments, receipts, exam results, attendance. Then
re-run:

- tenant isolation and cross-school probes (both directions);
- the four original risks S1-001…S1-004 **populated**, not merely as definitions;
- the Phase H matrix (`tests/db/section1-phaseh-dal-matrix.test.mjs`) — it builds its own fixtures
  and needs no seeded data, so it runs as-is;
- the 83-table sweep and the 145-function guard.

If a vulnerability appears: reproduce → write the failing test → root cause → fix → targeted suite →
full suite → adversarial re-audit → record. **Do not** fix by widening a permission.

---

## 10. Report back in this shape

```
command | identity | result | exit code | PASS/FAIL/BLOCKED
```

plus, for anything FAIL: the exact finding code, the migration names involved, and whether the same
thing reproduces on local PostgreSQL 16 (if it does not, say so — that difference is itself the
finding).

**Section 1 can be CLOSED only when:** `verify:neon-runtime` reports `verified` on a complete ledger,
all six commands PASS with hosted evidence, Phase F pooling is proven, the populated two-school tests
PASS, and the browser acceptance run is green. Until then it stays OPEN, and a partial result must be
reported as BLOCKED or NOT VERIFIED — never as PASS.

---

## 11. Things that will bite you

| trap | what happens |
|---|---|
| Computing the fingerprint by hand | `target_expected_mismatch`; looks like a security failure, is a typo |
| Using the pooled host for `npm run migrate` | DDL and session state break; the runner may refuse |
| Applying migrations as `authenticated` | finding A means the app role can write the ledger — the record of what ran becomes untrustworthy |
| Trusting a count instead of names | this is precisely how 53 missing migrations went unnoticed for months |
| Testing permissions as the login | D-1: the app switches to `authenticated`; the login's privileges are not what user requests run under |
| Running the destructive DB suites against Neon | `tests/db/require-disposable-target.mjs` will refuse; do not bypass it with `ALLOW_NON_LOCAL_TEST_DB` |
| Enabling `SMS_DISPATCH_ENABLED=on` | never, on this branch, for any reason |
| Reporting "Section 1 PASS" from a stale branch | the definitions are pre-fix; it is not evidence |
