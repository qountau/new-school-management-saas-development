# 03 — Security and privacy decisions

> **Historical document — superseded.** The current runtime is Neon PostgreSQL, self-managed Better Auth, Kysely/SQL and private Cloudflare R2. Do not follow Supabase, Drizzle push, or removed bootstrap instructions here. Use `README.md` and `docs/remediation/ENGINEERING_REMEDIATION_REPORT_NEON_BETTER_AUTH_R2_2026-12-02.md`.

## Decisions

1. **RLS is an independent layer.** The DAL checks permissions (`need()`), and PostgreSQL enforces the same rules even if the DAL is bypassed. Tests run SQL directly as `authenticated` users.
2. **The school id is never trusted from the browser.** The `school_hint` cookie only suggests a school; `getCtx()` accepts it only if `my_schools()` confirms an active membership in an active school. Server actions re-derive the school from the session.
3. **Least privilege by default.** Default privileges are revoked; every table grant is explicit; money tables are read-only for API roles (writes only through `SECURITY DEFINER` functions that check permissions); update grants are column-level.
4. **Platform admin ≠ school access.** `platform_admins` has no policies or grants; platform functions return school metadata only. Verified: a platform admin sees 0 rows of students, guardians, invoices, payments, attendance.
5. **No personal data in audit logs.** Triggers record changed column *names*, never values.
6. **Money.** `NUMERIC(14,2)`; amounts travel as strings in the app; payments are idempotent (`school_id + idempotency_key`, advisory lock); duplicate bank/mobile references are rejected; rows are append-only; corrections are reversals/adjustments with a reason.
7. **Service worker** caches only static assets and an offline page — never HTML, API, receipts or exports.
8. **Security headers**: `nosniff`, `X-Frame-Options: DENY`, strict referrer policy, restrictive permissions policy. A CSP **is** configured in `next.config.ts` (see `docs/audit-loop/SECTION-4-DATA-FLOWS.md` §7 for the measured directives); it is origin-allowlist based rather than nonce-based, and since Section 4 it also carries `sandbox allow-scripts allow-same-origin allow-forms` because documents are fetched from the R2 origin.
9. **Sessions** (sandbox): signed, httpOnly, SameSite=Lax, Secure in production, 7 days. Passwords: scrypt. Replaced by Supabase Auth.

## Verification queries (run on each environment)

```sql
-- every public table must have RLS enabled (expect 0 rows)
select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity and c.relname <> '_local_migrations';

-- no table should be readable by anon (expect 0 rows)
select table_name from information_schema.role_table_grants where grantee = 'anon' and table_schema = 'public';

-- api roles must not be able to write money tables directly (expect only SELECT)
select table_name, privilege_type from information_schema.role_table_grants
where grantee = 'authenticated' and table_name in ('payments','receipts','invoices','payment_allocations');
```

## Storage (unverified here)

Bucket `school-documents` private, 10 MB limit, PDF/JPEG/PNG only; object keys are
`uploads/<school_uuid>/<single safe segment>`, enforced structurally (not by prefix) in both
`src/lib/storage/keys.ts` and the database; access is by short-lived server-generated signed URL
only. Section 4 closed the gap between the bucket's prefix rule and the application: the prefix
is no longer the boundary, cross-school traversal and `%2e%2e` aliases are refused, and the
download route applies the same relationship rule as the policy.

## Items that need a qualified Tanzanian professional (not certified here)

- Personal Data Protection Act, 2022: lawful basis and consent for **children's data**, registration with the Personal Data Protection Commission, data-processor contracts (Supabase, Vercel), cross-border transfer rules, breach notification, retention periods and deletion workflow.
- Terms of use and privacy notice text (the sign-up checkbox links to none yet).
- Tax/receipt requirements (TRA/EFD) for school fee receipts: the current receipt is an internal receipt, **not** a fiscal receipt.

## Known gaps

MFA, rate limiting beyond login, backup and recovery plan, error monitoring.

**Updated by Section 4 (see `docs/audit-loop/SECTION-4-DATA-EXPOSURE.md`):**

- **CSP and security headers** are configured and measured on a production build (no longer a gap).
- **Retention/purge is implemented.** `/api/cron/retention` (POST-only for a live run) purges
  messages/SMS bodies older than 1 year and soft-deleted records older than 90 days, records
  each run in `retention_runs`, and is dry-run by default. Three documented deviations: there
  is no `deleted_at` column, so the 90-day rule covers only tables that carry a deletion
  marker; bodies are replaced rather than nulled; audit logs are reported and never deleted.
  A GET that could purge for real was found and fixed (C5-01).
- **Teacher scoping** is enforced for attendance, exam results and mark entry (assigned
  classes/subjects only). The one remaining question is whether a teacher may *list* every
  student in the school (S4-06, needs owner) — intra-school, not cross-tenant.
- **File and document access** now follows one rule in policy and route: `documents.view`, or
  an active relationship to the exact student. A guardian whose link is revoked loses the file
  *and* the document record (`C6-01`), and loses guardians-only announcements (`C8-01`).
- **Backups remain NOT VERIFIED** — no restore has been exercised, so a "we delete it" claim
  cannot yet be reconciled with a backup that may still hold it. That reconciliation, and
  whether the windows match PDPA 2022, is **NEEDS-OWNER**.

## Cost note

Do not assume free tiers are suitable for production: Supabase Pro (daily backups, no pausing) and Vercel Pro are the realistic baseline; prices change, confirm on the providers' pricing pages. SMS/email providers, when added, are per-message costs.
