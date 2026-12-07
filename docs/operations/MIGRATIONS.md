# Migrations: forward-only, and what a failure leaves behind

Status: **MEASURED** for the behaviour described below (Section 5, cycle 4, tests
`tests/db/section5-cycle4-migration-failure.test.mjs`, `scripts/verify-migration-upgrade.mjs`,
`scripts/verify-migration-populated-upgrade.mjs`). **NOT VERIFIED** items are named at the end.

## How a migration is applied

`npm run migrate` (`scripts/lib/migrate.mjs`) applies every file under `db/migrations/` in
filename order. For each file:

1. Compare its SHA-256 with the checksum recorded in `public.schema_migrations`.
   - recorded and equal → skip;
   - recorded and **different** → abort the whole run *before* executing anything
     (`Migration integrity failure: <file> checksum changed after application`);
   - not recorded → apply.
2. `begin` → the file's SQL → insert the `schema_migrations` row → `commit`.
3. On any error: `rollback`, then abort with `Migration <file> failed: <reason>`.

A 16-digit version prefix orders the files; a session advisory lock (`pg_advisory_lock(727001)`)
serialises concurrent runs. The command requires a **direct** (unpooled) connection and refuses a
target it cannot prove is disposable, unless `MIGRATION_ALLOW_UNVERIFIED_TARGET=1` is set
deliberately (finding S5-03).

## What a failed migration leaves behind — measured

A probe ran the real ordering (`begin` → DDL → `schema_migrations` insert → failure → `rollback`)
against a disposable database:

| question | measured answer |
|---|---|
| Was anything committed? | No. `schema_migrations` 151 → 151 rows. |
| Is the failed file recorded as applied? | No. It would be re-attempted on the next run. |
| Is a partial table left behind? | No. `to_regclass()` returned null. |
| Does a corrected retry apply? | Yes. |
| Is a changed already-applied file refused? | Yes, before execution. |

So the recoverable state after a failure is: **the database is exactly as it was at the last
successful file, and the failing file has done nothing.** Re-running after fixing the cause resumes
from that file.

## Operator runbook

1. **Read the error.** `Migration <version>_<name>.sql failed: <reason>`. The reason is the
   PostgreSQL error; the run stops there.
2. **Confirm nothing partial landed**: `select to_regclass('public.<expected_table>')` is null and
   `select * from schema_migrations where name = '<file>'` returns no row.
3. **Fix forward.** Edit the failing migration if it has never been applied anywhere — its checksum
   is only enforced once recorded, so an unapplied file is still editable. If it *has* been applied
   in another environment, add a **new** migration instead; editing an applied file aborts every
   environment that already ran it.
4. **Re-run** `npm run migrate`. It resumes at the failed file.
5. **If the failure is in a later file after an earlier one succeeded**, the earlier file is applied
   and recorded. Fix forward from there; do not try to revert it. There are no down-migrations by
   design — a reversed DDL script is written by hand, reviewed, and applied like any other change.

### Rollback versus forward-repair

- **Forward-repair is the default.** Every applied migration stays applied; corrections ship as new
  files. This is why the checksum guard exists: history is immutable.
- **A hand-written reversal is the exception**, for a change that must be undone before it is
  relied upon. It must be reviewed like a migration, applied by the same command path, and it must
  not be recorded as "undoing" — it is a new forward migration that happens to reverse an effect.
- **Never edit a recorded migration.** The guard will refuse the entire run in every environment
  that recorded the original checksum, including Production.

### Restoring instead of repairing

A failed migration never requires a restore, because it commits nothing. A *successful* migration
that later proves wrong is repaired forward. The only case that justifies a restore is data
corruption, which is a different runbook: see `BACKUP-AND-RESTORE.md`. Restoring Production is an
owner action and was never performed in this audit.

## Verification that runs in CI

- `npm run test:migrations` — 39 prerequisite/base + 112 upgrade files, the canonical contract, and
  an idempotent re-run (a second `migrate` applies nothing).
- `npm run test:migrations:populated` — 2 scenarios, 13 row classes preserved, 8 post-upgrade
  invariants, including an adversarial upgrade against a populated database.
- `tests/db/section5-cycle4-migration-failure.test.mjs` — the failure-atomicity table above, plus
  the checksum refusal.

## NOT VERIFIED (owner actions)

- **A production-scale migration has not been timed.** Neither the upgrade scripts nor this audit
  measured wall-clock duration against Production-sized data. Long-running `ALTER TABLE` /
  backfill on a large table can hold locks far longer than CI fixtures show. The batched-backfill
  pattern is used where a backfill exists, but no Production timing exists to quote.
- **Neon's branch/restore behaviour during an active migration is untested.** A restore of a
  branch that is mid-upgrade has not been exercised.
- **The advisory lock is session-scoped.** If a `migrate` process is killed hard (SIGKILL, OOM,
  runner teardown), the lock releases with the session — so a concurrent run may start while an
  operator still believes one is in flight. Confirm no other run is active before retrying.
- **No automatic pre-migration backup is taken by this repository.** Whether the platform provides
  one is a Neon plan property; see `BACKUP-AND-RESTORE.md`.
