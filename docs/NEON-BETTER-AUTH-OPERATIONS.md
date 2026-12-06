# Neon and Better Auth operations

## Connections and roles

Use Neon's pooled connection string as `DATABASE_URL` for the Next.js runtime. Use the direct connection string as `DATABASE_URL_UNPOOLED` only in migration/admin jobs. The migration command refuses the pooled-only configuration. These URLs may and should use different PostgreSQL logins; a grant made to the migration owner does not grant anything to the runtime login.

The `DATABASE_URL` login is a dedicated `LOGIN NOINHERIT` identity and must be a direct member of exactly `authenticated`, `maintenance_service`, `settlement_service`, and `sms_service`. Every PostgreSQL 16 membership must have `SET TRUE`, `INHERIT FALSE`, and `ADMIN FALSE`: workers explicitly use `SET LOCAL ROLE`, privileges must not be inherited, and the runtime login must not delegate roles. It must not be superuser, owner, `BYPASSRLS`, `CREATEROLE`, `CREATEDB`, or replication-capable. The service roles remain `NOLOGIN`. An authorized Neon owner configures the named runtime identity after migrations, substituting the reviewed identifier (never interpolating untrusted input):

```sql
alter role shuledesk_app_runtime login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
grant authenticated, maintenance_service, settlement_service, sms_service to shuledesk_app_runtime
  with inherit false, set true;
```

Do not run that example automatically or against an unconfirmed project/branch. From an approved operator environment, run `DATABASE_URL='…' npm run runtime:preflight`. This read-only check reports stable categories for missing roles, missing memberships, unexpected memberships, inheritance, login state, or elevated attributes without printing the URL or provider error. Run it separately against Preview and Production and retain sanitized output with the deployment SHA. CI creates separate migration-owner, runtime, and Better Auth logins and runs the same preflight, but disposable CI evidence does not establish Neon Production grants.

Create separate secret values for Preview and Production. `AUTH_DATABASE_URL` must connect directly as `AUTH_DB_ROLE` (default `better_auth_runtime`), not through `SET ROLE`, and not as the application or owner login. Migration `20261202000006_auth_role_isolation_and_totp_replay.sql` creates this privilege role as `NOLOGIN`; an authorized Neon/operator procedure must configure that exact role as `LOGIN NOINHERIT` without exposing its password. It must not be superuser, create-role, create-database, replication or bypass-RLS, and must have no role memberships. Preflight enforces these attributes. Business DAL queries explicitly enter the RLS application role with `SET LOCAL` inside a transaction. Never place an owner/direct URL in browser-visible variables.

Use `sslmode=verify-full` when supported by the Neon connection and trusted CA configuration; test it in Preview before changing Production. `sslmode=require` encrypts but does not provide the same hostname verification guarantee. Node.js 22.x is pinned in `package.json` and CI and must also be selected in Vercel.

## Initial migration

1. Take and verify a backup.
2. Restore it to a Neon Preview branch.
3. Run `DATABASE_URL_UNPOOLED=… DATABASE_TARGET_FINGERPRINT=<approved hash> npm run migrate`.
   Since C15-03 the runner refuses to apply DDL when it cannot prove which database it is
   pointed at; get the hash from `npm run auth:target-fingerprint`.
4. Run migration upgrade, DB, RLS and production-build gates.
5. Compare identity counts between `auth.users` and `better_auth."user"`.
6. Rehearse recovery for representative owner, staff, guardian and platform-admin accounts.

Legacy hashes are not migrated. Users establish a Better Auth password through mailed recovery. UUIDs do not change.

Before migration, record the intended Neon project, branch, endpoint and database in the change ticket without copying credentials. Generate a non-secret approved target fingerprint from the reviewed direct URL with `DATABASE_URL_UNPOOLED='…' npm run auth:target-fingerprint`, then store that hash as `DATABASE_TARGET_FINGERPRINT` in the matching environment. The hash covers normalized endpoint hostname (pooled/direct forms converge), port and database—not username, password or query parameters. It detects different configured branches/projects/endpoints even when database names match. It does **not** query authoritative Neon control-plane metadata; the owner must still compare the project/branch/endpoint in the Neon Console. Without the expected hash, preflight reports `PARTIAL` and health reports `provider_identity_unverified`, never a full target all-clear.

After migration, run `npm run auth:preflight` with `DATABASE_URL`, `AUTH_DATABASE_URL`, the direct owner-readable `DATABASE_URL_UNPOOLED`, and the expected fingerprint. The command is read-only: it never creates or alters schema. It separately diagnoses wrong endpoint/branch fingerprint, wrong database name, absent migration ledger, missing required authentication migrations, missing schema, missing tables, missing columns or indexes, wrong/direct login, unsafe role attributes/membership, and missing privileges. Connection values and provider errors are never printed. `DATABASE_URL_UNPOOLED` is required here only so an authorized operator can read `public.schema_migrations`; runtime health deliberately does not grant that ledger access to `better_auth_runtime`.

Use this owner-controlled sequence:

1. In Neon Console, record the intended project, branch, endpoint and database without copying credentials into a ticket.
2. Generate and compare the non-secret fingerprint from the reviewed direct URL.
3. Run `npm run auth:preflight` from an approved operator environment. Stop on every `FAILED` category.
4. If migrations are absent, review the exact repository revision and backup/recovery plan; applying `npm run migrate` is a separate, explicit owner action and is never performed by preflight or application startup.
5. Confirm the auth URL logs in directly as `better_auth_runtime`, the adapter schema is `better_auth`, and `/api/health` reports sanitized target and authentication checks only after redeployment.
6. Record Preview/Production evidence separately. Disposable tests and Preview success do not establish the Production target.

An authorized SQL operator may additionally run these read-only checks through the auth connection:

```sql
select current_database(), current_user;
select n.nspname, c.relname
from pg_class c join pg_namespace n on n.oid=c.relnamespace
where n.nspname='better_auth' and c.relname in ('user','session','account','verification','twoFactor','rateLimit')
order by c.relname;
select has_schema_privilege(current_user,'better_auth','USAGE');
select relname, has_table_privilege(current_user,format('better_auth.%I',relname),'SELECT,INSERT,UPDATE,DELETE')
from unnest(array['user','session','account','verification','twoFactor','rateLimit']) relname;
```

Expect six tables, schema usage, and all table checks true. `/api/health` must report both database checks `ok`; it intentionally suppresses SQL/provider details. If preflight fails, stop deployment: confirm URLs target the same Preview branch/database, restore from the verified backup if a migration damaged data, and correct role grants through a reviewed forward migration. Never delete migration history or auto-run migrations at startup.

## Mail

Set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` and `MAIL_FROM` separately in Preview and Production. `/api/health` treats missing or malformed mandatory mail configuration as unhealthy; an `ok` configuration check proves only presence/shape, not delivery. The application never prints or displays verification, recovery or activation links as a fallback.

Before acceptance, verify the sender domain with the SMTP provider and record non-secret evidence for: one valid SPF policy authorizing the provider; provider-issued DKIM selector(s) resolving and signing; a DMARC record with aligned From/DKIM or From/SPF domains (start with monitored policy, then enforce according to the owner's rollout); aligned bounce/return-path handling; and an approved `MAIL_FROM` identity. In Preview, deliver registration verification, unknown-address recovery, known-address recovery and owner activation to controlled recipient mailboxes. Confirm delivery, expiry/single use, spam disposition and that unknown/known reset requests have the same public response. Inspect logs to confirm no address beyond operational necessity and no token or one-time URL is emitted. Repeat Production smoke delivery only under approval; never paste received links into tickets or chat.

## Platform administrator MFA

Run the owner bootstrap script from a trusted operator environment with direct database authority and SMTP configured. The owner receives recovery instructions by email. On first `/platform` access, the server redirects an unenrolled administrator to `/security/two-factor`. Save recovery codes offline. Platform actions require a session created within ten minutes; reauthenticate when prompted.

If all factors are lost, use an audited operator procedure: verify identity out of band, revoke all Better Auth sessions, remove the old two-factor record with a reviewed direct-owner operation, and require immediate re-enrollment. Never send TOTP secrets or recovery codes through logs or support chat.

## Secret rotation

Rotate one environment at a time in Preview first. `BETTER_AUTH_SECRET` rotation invalidates or makes encrypted material unreadable unless versioned-secret migration is configured and rehearsed; do not rotate it casually. Rotate database, SMTP and R2 credentials at the providers, update Vercel/GitHub, redeploy, verify, then revoke old credentials. Record actor, time and evidence in the operational audit.

## Vercel and public access

In Vercel Project Settings → Deployment Protection, keep Preview deployments protected, but ensure the Production domain intended for customers does not require Vercel-team SSO. Review this setting manually; repository automation must not change it. Confirm the Production alias points to the approved commit and inspect the GitHub deployment/check record. An inaccessible Preview URL does not prove Production is down.

`DATABASE_URL_UNPOOLED` is needed only by explicit operator/CI migration commands and must not be required by runtime routes. Configure SMTP, Beem, R2, AzamPay and cron variables by the names in `.env.example`; inherited/team variables may satisfy them, so verify scope and presence without displaying values.

## Incident response

- Revoke affected sessions through Better Auth.
- Disable compromised SMTP/R2/database credentials at the provider.
- Preserve audit and financial history; never delete payment evidence.
- Pause reconciliation if provider integrity is uncertain.
- Restore only from verified backups and apply forward migrations.
- Treat external provider status as unverified until independently confirmed.
