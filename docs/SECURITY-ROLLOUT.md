# Making the database enforce tenant isolation

## What is wrong today
`withUser()` used to set the user id and stop. The app connects as the table owner, and PostgreSQL does not apply
row-level security (RLS) to a table owner. So the policies (and the 32 security tests, which switch to the
`authenticated` role explicitly) describe a protection that live requests do not get. Today every query relies on
the application remembering `school_id`.

`withUser()` now supports `DB_APP_ROLE`. When set (to `authenticated`), every request runs
`set local role authenticated`, and RLS applies to the app itself.

## Status: audit clean, role-ready
`npm run audit:rls` now reports **no application write depends on bypassing RLS for role `authenticated`** (was 14).
The paths it used to list are gone: school profile/settings/campuses go through `update_school_profile()`,
`update_school_settings()`, `add_campus()`; students/guardians/members go through purpose-built definer functions
with last-owner and permission checks; bank references and expenses go through their functions; online orders are
created through `create_gateway_order()`; the remaining raw-`UPDATE` paths were replaced. The audit runs in CI and
fails on any new application write that needs the bypass.

Keep using the owner connection ONLY for: login/session, the payment webhook, the cron jobs and migrations.

## Rollout (do it on a staging copy first)
1. On Neon make sure the connecting user may assume the role: `GRANT authenticated TO <your_app_db_user>;`
   (a missing grant is the most likely cause of the original "permission denied"; I could not test this on Neon).
2. Convert the rows above, one PR each, with a DB test per function (see `tests/db/billing.test.mjs` for the pattern).
3. `DB_APP_ROLE=authenticated npm run audit:rls` must print "No application write depends on bypassing RLS".
4. Click through every screen on staging with `DB_APP_ROLE=authenticated`.
5. Enable in production. CI already runs `DB_APP_ROLE=authenticated npm run check:rls`, which fails if the role could
   bypass RLS or if a tenant table lacks RLS.
6. Keep using the owner connection ONLY for: login/session, the payment webhook, the cron job and migrations.

## Not part of this change
Per-school databases (the Neon provisioner) were never wired into the app and have been removed. Shared database plus
RLS is the architecture the migrations are built for.
