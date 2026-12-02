# Neon and Better Auth operations

## Connections and roles

Use Neon's pooled connection string as `DATABASE_URL` for the Next.js runtime. Use the direct connection string as `DATABASE_URL_UNPOOLED` only in migration/admin jobs. The migration command refuses the pooled-only configuration.

Create separate secret values for Preview and Production. The runtime connection role must be able to operate Better Auth's isolated schema and assume only the narrowly granted application service roles. Business DAL queries explicitly enter the RLS application role with `SET LOCAL` inside a transaction. Never place an owner/direct URL in browser-visible variables.

## Initial migration

1. Take and verify a backup.
2. Restore it to a Neon Preview branch.
3. Run `DATABASE_URL_UNPOOLED=… npm run migrate`.
4. Run migration upgrade, DB, RLS and production-build gates.
5. Compare identity counts between `auth.users` and `better_auth."user"`.
6. Rehearse recovery for representative owner, staff, guardian and platform-admin accounts.

Legacy hashes are not migrated. Users establish a Better Auth password through mailed recovery. UUIDs do not change.

## Mail

Set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` and `MAIL_FROM`. Restrict the sender domain and configure SPF, DKIM and DMARC. Missing settings cause delivery to fail; the application never displays a secret link as fallback. Test unknown-address responses for identical user-visible behavior.

## Platform administrator MFA

Run the owner bootstrap script from a trusted operator environment with direct database authority and SMTP configured. The owner receives recovery instructions by email. On first `/platform` access, the server redirects an unenrolled administrator to `/security/two-factor`. Save recovery codes offline. Platform actions require a session created within ten minutes; reauthenticate when prompted.

If all factors are lost, use an audited operator procedure: verify identity out of band, revoke all Better Auth sessions, remove the old two-factor record with a reviewed direct-owner operation, and require immediate re-enrollment. Never send TOTP secrets or recovery codes through logs or support chat.

## Secret rotation

Rotate one environment at a time in Preview first. `BETTER_AUTH_SECRET` rotation invalidates or makes encrypted material unreadable unless versioned-secret migration is configured and rehearsed; do not rotate it casually. Rotate database, SMTP and R2 credentials at the providers, update Vercel/GitHub, redeploy, verify, then revoke old credentials. Record actor, time and evidence in the operational audit.

## Incident response

- Revoke affected sessions through Better Auth.
- Disable compromised SMTP/R2/database credentials at the provider.
- Preserve audit and financial history; never delete payment evidence.
- Pause reconciliation if provider integrity is uncertain.
- Restore only from verified backups and apply forward migrations.
- Treat external provider status as unverified until independently confirmed.
