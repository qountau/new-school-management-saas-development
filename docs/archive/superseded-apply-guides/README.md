# Archive — superseded apply guides

These documents were written for a **different workflow and a different tree** than the
one this repository uses today, and were moved here so the active project no longer
carries the retired Selcom gateway provider in its documentation.

## Why they are here

They are apply/merge manifests from the AzamPay cut-over period. Every one of them
instructs the operator to copy files and run `rm -f` against paths under
`supabase/migrations/`, e.g.

```
rm -f supabase/migrations/20261130000002_restore_historical_selcom.sql
```

There is **no `supabase/` directory in this repository** and there has not been for some
time — migrations live in `db/migrations/` and are applied by `npm run migrate`. Running
any of these guides verbatim today would either fail or, worse, be pointed at the wrong
files by someone in a hurry. They were also referenced by nothing: no script, test,
workflow or document in the repo linked to them.

## What this does and does not change

- **Nothing functional.** No migration, script, test or application file is affected.
  These are static historical notes.
- **Nothing was deleted.** Every file is byte-identical to its previous content; only its
  path changed (`git mv`, so history follows it).
- **`db/migrations/20261130000005_restore_historical_selcom.sql` stays exactly where it
  is.** It is applied history and is not editable. The provider identity it restores was
  retired going *forward* by `db/migrations/20261203000060_retire_selcom_provider.sql`,
  which refuses to run if any row still carries it and never rewrites financial data.

## If you are looking for current guidance

| You want | Read this instead |
| --- | --- |
| How to set up the database | `README.md` |
| What migrations exist and their order | `db/migrations/` |
| Database/identity gates and CI | `.github/workflows/ci.yml` |
| The Section 1/2 audit findings and decisions | `docs/audit-loop/` |

The one genuinely current document in this set is the historical inventory below, kept
because it records *what* was removed at cut-over time and is useful only as history.

- `STAGE1_REMOVAL_INVENTORY.md` — inventory of the original Selcom removal (2026-11-30).
