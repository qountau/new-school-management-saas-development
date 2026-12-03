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

Use the owner connection only for explicit migration/operator work. Runtime web requests, payment processing, and cron workers use the dedicated `DATABASE_URL` login and enter only their allowlisted roles. Better Auth uses its separate direct login.

## Rollout (do it on a staging copy first)
1. After migrations, an authorized Neon owner configures the reviewed runtime login as `LOGIN NOINHERIT` and grants exactly `authenticated`, `maintenance_service`, `settlement_service`, and `sms_service`. Never grant owner, superuser, `BYPASSRLS`, create-role, create-database, or replication privileges.
2. Run `DATABASE_URL='…' npm run runtime:preflight` against the confirmed Preview target. It is read-only and fails separately for missing roles, memberships, login attributes, inheritance, elevation, or unexpected memberships.
3. `DB_APP_ROLE=authenticated npm run audit:rls` must print "No application write depends on bypassing RLS".
4. Exercise web, payment, SMS, invoice, reminder, settlement, and cleanup RPCs on Preview under the runtime login.
5. Repeat the read-only preflight against the independently confirmed Production target before deployment; record sanitized output and deployment SHA. CI's disposable login is not Production evidence.
6. Keep the owner URL out of deployed runtime variables and routes; retain it only for explicit operator migration procedures.

## Not part of this change
Per-school databases (the Neon provisioner) were never wired into the app and have been removed. Shared database plus
RLS is the architecture the migrations are built for.
