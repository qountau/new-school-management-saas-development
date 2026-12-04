# Cycle R12 — Worker least-privilege lockdown: review of the proposed ad-hoc SQL

**Date:** 2026-12-03 · **Baseline:** `d8b819a` + R11 (`6724f7e`)
**Question asked:** should the "Master Lockdown" block be pasted into the Neon SQL editor, or made a permanent fix?

**Answer: neither, as written.** It is ~90% a no-op and its one real effect removes a grant that has no
in-code caller — so it is safe, but it also does not do what its comment claims, and it leaves three larger
holes untouched. It is now a migration instead: `db/migrations/20261203000045_worker_least_privilege_lockdown.sql`
(89 migrations total), idempotent, re-asserted on every `npm run migrate`.

---

## 1. Measured effect of the proposed block, verbatim

Run inside one transaction against a freshly migrated database, then rolled back:

```
BEFORE         workerTableGrants=["maintenance_service=4"]  tablesWithPublicEntry=0  inheritingWorkers=0
AFTER          workerTableGrants=[]                          tablesWithPublicEntry=0  inheritingWorkers=0
ROLLED BACK    workerTableGrants=["maintenance_service=4"]
```

Every statement executed without error. **The entire net effect is dropping four grants.**

| Goal in the comment | Actual state before the block | Effect |
| --- | --- | --- |
| "Forces worker roles to `NOINHERIT`" | **Already true.** `rolinherit=false` for all three | none — re-affirms |
| "Revokes all table access from worker roles" | **Already true** except one table | drops `storage_cleanup_cursors`×4 |
| "Revokes all table access from `PUBLIC`" | **Already true.** 0 tables carry a PUBLIC entry | none |
| "Changes default privileges so future tables are also locked" | **Already the default.** A new table grants nothing to anon/authenticated/worker | none — `pg_default_acl` unchanged |

The four grants removed are the deliberate, explicit grant at
`db/migrations/20261202000007_storage_reservations_and_lifecycle.sql:126`:

```sql
grant select,insert,update,delete on public.storage_cleanup_cursors to maintenance_service;
```

## 2. Does removing them break the R2 cleanup cron? No — verified two ways

`src/app/api/cron/r2-cleanup/route.ts:11` connects and issues `set local role maintenance_service`, then
calls **only functions**: `storage_cleanup_cursor`, `advance_storage_cleanup_cursor`,
`try_acquire_worker_lease`, `release_worker_lease`, `peek_file_deletions`, `claim_file_deletions`,
`finish_file_deletion_worker`, `storage_referenced_paths`, `record_storage_cleanup_run`. All are
`SECURITY DEFINER`, so they read the table as the owner and never need the caller to hold a table grant.

Measured directly:

```
=== BEFORE revoke ===
  direct select               -> OK rows=0
  definer cursor read         -> OK rows=1
  definer cursor advance      -> OK rows=1
  worker lease acquire        -> OK rows=1
=== AFTER revoke (your block) ===
  direct select               -> 42501 permission denied for table storage_cleanup_cursors
  definer cursor read         -> OK rows=1
  definer cursor advance      -> OK rows=1
  worker lease acquire        -> OK rows=1
```

So the cron is unaffected, and the revoke genuinely tightens the surface: worker access flows only through
audited definers, and a compromised worker credential can no longer bulk-scan its own operational tables.
**That is why the revoke was adopted rather than rejected** — it is a real (if small) improvement, and the
grep for `storage_cleanup_cursors` in `src/` and `scripts/` returns no direct-use call site.

## 3. Three holes the block does not touch

1. **Sequences.** `REVOKE ALL ON ALL TABLES` leaves sequence privileges alone. A worker holding `USAGE` +
   `UPDATE` on a sequence can read or advance it with every table privilege revoked. Current measured state:
   9 sequences in `public`, **0** worker grants — so no live hole, but the block would not have closed one.
   The migration revokes on sequences explicitly.
2. **Functions default to PUBLIC EXECUTE.** 63 functions in `public` were `proacl IS NULL` and therefore
   PUBLIC-executable. All 63 are SECURITY **INVOKER** (pgcrypto wrappers and trigger helpers), so this was
   not an escalation path — but any *future* function created without an explicit ACL would silently be
   callable by `anon` and by every worker. The migration revokes `EXECUTE` from PUBLIC and then restores
   exactly the pre-existing effective access from a catalogue snapshot.
3. **Schema CREATE.** The block does not remove `CREATE` on `public`/`auth` from the workers. Measured:
   `authenticated` has `CREATE` on neither schema, and the worker roles should not either. The migration
   revokes it.

## 4. A fragility I hit and removed

My first version of the migration listed `GRANT` statements by hand. It failed on the first run:

```
Migration 20261203000045_... failed: function
public.record_storage_cleanup_run(text, integer, integer, ...) does not exist
```

The real signature is `record_storage_cleanup_run(bigint, boolean, integer, ...)`. A hand-maintained grant
list duplicates the migration history and drifts. The shipped version instead **snapshots** the effective
`EXECUTE` set per role before the revoke and restores it from `pg_proc`, so it cannot disagree with reality:

```sql
create temporary table r12_fn_snapshot on commit drop as
select p.oid, p.oid::regprocedure::text as signature,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') as app_exec, ...
```

This also protects the `proacl IS NULL` functions: revoking from PUBLIC would otherwise have taken
`gen_random_uuid()`, `count_siblings()`, `sibling_rank()` and the trigger helpers away from `authenticated`
too.

## 5. Verification inside the migration

The migration raises `42501` and aborts rather than leaving a silent gap, checking:
worker table grants = 0 · tables with a PUBLIC entry = 0 · worker sequence grants = 0 · inheriting workers = 0 ·
and explicitly that `maintenance_service` still holds `storage_cleanup_cursor(text)` and
`advance_storage_cleanup_cursor(text,text,integer)` — the two calls whose loss would break the R2 cron at 04:00.

## 6. Tests

`tests/db/section1-cycle-r12-worker-lockdown.test.mjs` — **14 tests**, part of `npm run test:db`
(**334** total, was 320; migrations 39 + **50**).

- worker roles are NOINHERIT and non-login; no worker grant on a table other than `storage_cleanup_cursors`
  (now zero); no worker grant on any table carrying `school_id`; no worker RPC reachable by
  `authenticated`/`anon` (17 checked, **0** reachable); no PUBLIC entry on any `public`/`auth` relation; a new
  table grants nothing.
- the seven R2-cleanup calls all succeed as `maintenance_service`; and `maintenance_service` cannot read
  `storage_cleanup_cursors`, `worker_leases` or `uploaded_files` directly.

**A measurement trap worth recording:** my first probe reported `189 PUBLIC table grants` because
`information_schema.role_table_grants` was queried for `grantee='PUBLIC'` **without filtering
`table_schema`** — those rows are `pg_catalog` (127) and `information_schema` (62) system relations, which are
PUBLIC-readable by design. Authoritative check: `pg_class.relacl ~ '\{='` over `public`/`auth` → **0**.

## 7. Recommendation

Run `npm run migrate`, not the SQL editor block. The editor version is not wrong, but it is untracked drift:
it will not survive a rebuilt branch or a `migrate` from empty, it misses sequences, functions and schema
CREATE, and it removes a grant without recording why. The migration does the same work plus those three
holes, re-asserts itself on every run, and fails loudly if any invariant regresses.

## 8. Gates

`test:db` **334/334** · r12 lockdown 14/14 · auth 13/13 · storage 9/9 · runtime contract 5/5 ·
migrations 39+50 idempotent · populated 2/13/8 · `check:rls` + `audit:rls` PASS · unit 243/243 ·
typecheck / lint / build clean.
