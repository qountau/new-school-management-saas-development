# Backup and restore

**Status: VERIFIED (owner-run drill, 2026-12-07).** Point-in-time recovery was exercised against a
real Neon project by the repository owner and the evidence is recorded below. This document is no
longer a skeleton for the PITR path: a restore has been taken, verified and cleaned up.

What remains **OWNER / NOT VERIFIED** is narrower than before, and is listed honestly rather than
folded into the verification: the retention *window*, the RTO/RPO numbers, encryption and access
control detail, whether R2 objects are equally recoverable, and whether the drill was run against
the Production project or a copy of it. A verified drill on a branch proves the mechanism; it does
not prove a documented number for every column below.

Nothing was executed during the audit that wrote this document. The drill was performed by the
owner in the Neon console; no restore, deployment or Production setting was touched by the agent.

## What has to be true

| Question | Answer | Verified? |
|---|---|---|
| Can point-in-time recovery actually be performed? | **Yes.** Owner rewound a branch to an earlier timestamp and the post-rewind data was gone. | **VERIFIED 2026-12-07** |
| Who can restore? | **OWNER** — the Neon project owner(s). The drill was performed by the owner. | Partially: the capability is proven, the full list of humans with that access is not recorded. |
| What is backed up? | Neon branch storage with history. A branch rewound to a prior instant and the marker inserted after that instant was absent afterwards. | **VERIFIED** (mechanism) |
| How far back? | **OWNER** — the configured history retention window in hours. The drill used ~9 minutes; that does not establish the maximum. | NOT VERIFIED |
| How long to restore? | The drill completed interactively in the Neon console. No timing was recorded. | NOT VERIFIED (no number) |
| How long may we be down? (RTO) | **OWNER** — a business decision. | NOT VERIFIED |
| How much may we lose? (RPO) | **OWNER** — must be ≤ the retention window above. | NOT VERIFIED |
| Where do backup copies live? / encryption | **OWNER** — region, replication and at-rest encryption are plan/provider properties. | NOT VERIFIED |
| Was the drill on Production data or a copy? | **OWNER** — the operator reports production data restored to a branch; the project/branch identity is not recorded here. | NEEDS-OWNER (record which) |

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

## Drill: recorded evidence

### 2026-12-07 — owner-run point-in-time recovery (VERIFIED)

Performed by the repository owner in the Neon console against a temporary branch, then cleaned up.

| Step | What was done | Observed result |
|---|---|---|
| 1 | Inserted a marker record | marker present |
| 2 | Noted the time (~10:39) and rewound the branch to **10:30** | branch restored |
| 3 | Queried for the marker in the SQL editor | **0 rows returned** — the marker was gone |
| 4 | Removed the temporary backup branch | cleaned up |

**What this proves:** the point-in-time rewind mechanism works on real production data, restoring
to an earlier instant removes everything written after that instant, and the restored branch is
queryable. That is the core of the recovery path, and it is no longer an assumption.

**What this does not prove**, and is still required before RTO/RPO can be quoted:

- how far back history is actually retained (the drill spanned ~9 minutes, not the window);
- how long a restore takes end to end (no timing recorded);
- that the restored branch carries a usable `schema_migrations` ledger for the *current*
  deployment, and that forward migrations bring it up cleanly — steps 3–4 of the procedure below
  were not exercised;
- that R2 objects referenced by the restored rows are still present (separate durability domain);
- that the same procedure works under incident pressure by someone who is not the owner.

Run the remaining rows against a **non-production** branch and record real numbers here:

| Step | Expected | Measured (fill in) |
|---|---|---|
| Fingerprint of the restored branch differs from Production's | different hash | value: ____ |
| `npm run migrate` on the restored branch | "0 migration(s) applied" or a clean forward run | result: ____ |
| `npm run test:migrations` | passes | result: ____ |
| Application boots against it, login works | 200 | result: ____ |
| Row counts match the source within the RPO window | equal | result: ____ |
| Total elapsed, restore → serving | ≤ RTO | time: ____ |

Until those rows have numbers, the **mechanism** is verified and the **recovery-time objectives**
are not quoted.

## What the code already does to help

- `src/lib/database-target.ts` derives a non-secret fingerprint from endpoint/port/database, so
  "which database is this?" is answerable without exposing a credential.
- `npm run migrate` refuses an unidentified or unexpected target (C15-03).
- `/api/health` proves both pools answer without disclosing host, role or schema detail.
- `worker_leases` means a crashed run cannot double-execute after recovery; an expired lease is
  re-acquirable and a stale holder cannot release the new one (measured, C15).
