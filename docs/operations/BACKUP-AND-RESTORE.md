# Backup and restore

**Status: NOT VERIFIED.** Nothing in this document has been confirmed against the live Neon
project. Every value marked **OWNER** must be filled in by someone with access to the Neon
console; every value marked **NOT VERIFIED** is a claim this repository cannot check. Do not
promote this document to "verified" until the restore drill at the end has actually been run and
its measured recovery time recorded.

Nothing here was executed during the audit that wrote it. No restore was triggered, and no
Production setting was read or changed.

## What has to be true

| Question | Answer | Verified? |
|---|---|---|
| Who can restore? | **OWNER** — the Neon project owners. Record every human and role that can create or restore a branch. | NOT VERIFIED |
| What is backed up? | Neon's continuous storage + point-in-time restore, *if* it is enabled on the plan. `DATABASE_TARGET_FINGERPRINT` identifies the project but says nothing about its retention policy. | NOT VERIFIED |
| How far back? | **OWNER** — the configured PITR / history retention window (hours). | NOT VERIFIED |
| How long to restore? | **OWNER** — measured, not estimated. See "Drill". | NOT VERIFIED |
| How long may we be down? (RTO) | **OWNER** — a business decision, not a technical one. | NOT VERIFIED |
| How much may we lose? (RPO) | **OWNER** — must be ≤ the retention window above, or the window is wrong. | NOT VERIFIED |
| Where do backup copies live? | **OWNER** — same region as the project, or replicated elsewhere? | NOT VERIFIED |

A PDPA 2022 position on backup retention and cross-border storage is **NEEDS-OWNER** and is not
asserted here.

## What is in the database (and therefore in scope)

Everything: tenant data (schools, students, guardians, invoices, payments, message history),
identity (`better_auth.*` plus `public.users`), the audit trail (`audit_logs`, `retention_runs`,
`storage_cleanup_runs`, `worker_leases`) and the migration ledger (`schema_migrations`).

**Not** in the database: uploaded documents. Those live in the private R2 bucket and are governed
by R2's own durability, not by a Neon restore. Verify with Cloudflare that object versioning or
lifecycle rules on `uploads/` do not expire live documents — `docs/R2-SETUP.md` warns against a
broad lifecycle rule for exactly this reason. R2 durability is **NOT VERIFIED**.

Restoring the database without the bucket (or the reverse) leaves documents referenced by rows
whose objects are gone, or objects with no rows. Both are survivable — the cleanup job treats
unreferenced objects as orphans after the grace period — but a restore must state which of the two
it is doing.

## Restore procedure

Two rules that override everything else:

1. **Never restore over the live database.** Neon restores into a *branch*. Restore into a new
   branch, point a preview at it, verify, and only then decide whether to promote.
2. **Never restore a database without deciding what happens to migrations.** The restored branch
   carries the `schema_migrations` ledger from the restore point. If the current deployment is
   ahead of it, the application will run against an older schema. Apply forward migrations to the
   restored branch *before* pointing anything at it.

```bash
# 1. Restore the branch (Neon console or CLI — OWNER does this, the agent must not).
#    Record: branch id, restore timestamp, who did it.

# 2. Identify the branch. This is the guard that makes the rest safe.
DATABASE_URL_UNPOOLED='postgresql://…restored-branch…' npm run auth:target-fingerprint
#    → a 64-hex fingerprint that differs from Production's

# 3. Confirm the schema the branch actually has.
DATABASE_URL_UNPOOLED='…' DATABASE_TARGET_FINGERPRINT='<the new fingerprint>' npm run test:migrations

# 4. Bring it forward if the deployment is ahead of the restore point.
DATABASE_URL_UNPOOLED='…' DATABASE_TARGET_FINGERPRINT='<the new fingerprint>' npm run migrate

# 5. Verify identity and tenant boundaries before anything points at it.
npm run auth:preflight        # schema, role, tables/columns/indexes
npm run check:rls             # tenant visibility under the real runtime role
npm run test:migrations:populated
```

The C15-03 guard is what makes step 2 load-bearing: `npm run migrate` refuses to apply DDL when
it cannot identify its target, so a copy-pasted Production string into a restore shell fails
closed instead of migrating the wrong database.

## Drill: the only evidence that counts

A restore that has never been exercised is a hope. Run this against a **non-production** branch
and record real numbers:

| Step | Expected | Measured (fill in) |
|---|---|---|
| Restore a branch from a point 24 h ago | branch created | time: ____ |
| Fingerprint differs from Production's | different hash | value: ____ |
| `npm run migrate` on the restored branch | "0 migration(s) applied" | result: ____ |
| `npm run test:migrations` | passes | result: ____ |
| Application boots against it, login works | 200 | result: ____ |
| Row counts match the source within the RPO window | equal | result: ____ |
| Total elapsed, restore → serving | ≤ RTO | time: ____ |

Until this table has numbers in it, this repository's recovery position is **NOT VERIFIED**, and
the Section 5 exit condition for backup/restore is unmet.

## What the code already does to help

- `src/lib/database-target.ts` derives a non-secret fingerprint from endpoint/port/database, so
  "which database is this?" is answerable without exposing a credential.
- `npm run migrate` refuses an unidentified or unexpected target (C15-03).
- `/api/health` proves both pools answer without disclosing host, role or schema detail.
- `worker_leases` means a crashed run cannot double-execute after recovery; an expired lease is
  re-acquirable and a stale holder cannot release the new one (measured, C15).
