# Fresh start: Neon, Better Auth and private R2

This is the current operational setup. `db/migrations` is the only schema source. Do not run Drizzle push, retired bootstrap SQL, or Supabase tooling.

## 1. Prepare Preview first

Create a Neon Preview branch and a verified backup/restore point. Provision three server-only connections to the same Neon project, branch and database:

- `DATABASE_URL`: pooled least-privilege application login.
- `AUTH_DATABASE_URL`: pooled dedicated Better Auth login named by `AUTH_DB_ROLE` (default `better_auth_runtime`).
- `DATABASE_URL_UNPOOLED`: direct migration-owner connection; used only by explicit migration/admin commands.

Use verified TLS (`sslmode=verify-full`) where the Neon client/CA configuration supports it. Never expose any URL through `NEXT_PUBLIC_*`.

## 2. Apply schema explicitly

```bash
npm ci
# C15-03: migrations refuse to run unless the target is identified. Either pass the approved
# fingerprint (the same value auth:preflight uses) or acknowledge an unverified target.
DATABASE_URL_UNPOOLED='postgresql://…direct…?sslmode=verify-full' \
DATABASE_TARGET_FINGERPRINT='<approved non-secret hash>' npm run migrate
DATABASE_URL='postgresql://…app…' \
AUTH_DATABASE_URL='postgresql://…auth…' \
AUTH_DB_ROLE=better_auth_runtime \
DATABASE_TARGET_FINGERPRINT='<approved non-secret hash>' npm run auth:preflight
```

Generate the approved hash first with `DATABASE_URL_UNPOOLED='…' npm run auth:target-fingerprint`. Migrations never run at application startup. The preflight is read-only and suppresses credentials/provider errors. It verifies configured endpoint identity, database, expected role, `better_auth` schema, required tables/columns and runtime privileges. The hash is not Neon control-plane proof, so the owner must also confirm project/branch/endpoint in Neon Console.

Migration `20261202000006_auth_role_isolation_and_totp_replay.sql` creates the privilege role as `NOLOGIN`. For a fresh self-managed PostgreSQL installation, an authorized database owner must enable the exact role as a login and set its password through a secure provider/operator channel. On Neon, create/configure the corresponding role using the approved Neon role procedure, then apply the migration grants. Do not use the application or owner login as `AUTH_DATABASE_URL`.

## 3. Configure runtime services

Copy `.env.example` and set server-only values. Generate `BETTER_AUTH_SECRET` and `UPLOAD_INTENT_SECRET` with `openssl rand -base64 48` — two independent keys, because one secret must not authorise two trust boundaries. Without `UPLOAD_INTENT_SECRET`, document uploads are refused and `/api/health` reports `runtime_configuration` as an error. Configure SMTP before provisioning users; activation and recovery links are delivered only by email and are never displayed to administrators. Configure private R2 using `docs/R2-SETUP.md`.

## 4. Create the platform owner and first school

Run `npm run bootstrap:owner -- you@example.com "Your Full Name"` from a trusted operator environment with the required database and SMTP configuration. The owner receives activation by email. No setup credential or link is printed.

Sign in, enroll TOTP, then use `/platform/schools/new`. New school owners also receive activation by email. A delivery failure is reported as such and never replaced with a displayed link.

## 5. Verify before Production

Run `npm run ci`, the auth preflight, SMTP delivery tests, `npm run r2:selftest` against a non-Production bucket, provider sandbox payment tests, and browser authentication/accessibility checks. Confirm `/api/health` reports application and authentication database readiness without exposing internals.

Production migration, role/password changes, Vercel settings, provider actions and deployment require explicit approval and a rollback window.
