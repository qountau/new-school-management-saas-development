# 02 — Handover and merging with the other project

> **Historical document — superseded.** The current runtime is Neon PostgreSQL, self-managed Better Auth, Kysely/SQL and private Cloudflare R2. Do not follow Supabase, Drizzle push, or removed bootstrap instructions here. Use `README.md` and `docs/remediation/ENGINEERING_REMEDIATION_REPORT_NEON_BETTER_AUTH_R2_2026-12-02.md`.

> **2026-12-02 update:** Supabase SSR authentication is now implemented in `src/lib/auth.ts`, `src/proxy.ts`, and `/auth/callback`. Production refuses `AUTH_PROVIDER=local`. Older instructions below that say to replace or remove `src/lib/auth.ts` are superseded; live provider configuration and authorized Preview verification remain owner actions.

## Important: what this repository is

The other AI's work was **not present** in this workspace. I started from an empty Next.js + Drizzle template, so nothing here was built "on top of" it. This repository is therefore an **independent, verified implementation of the same specification**, built so its parts can be compared with and moved into the other project.

Your summary says the other project has 40+ tables, ~40 pages and ~870 Kiswahili strings. This repository has **42 tables and 1 view** (batches 1–8), **29 pages**, and **669 translation keys per language** (English and Kiswahili, type-checked so none can be missing). **If the other project is more complete, keep it as the base** and take only the parts below. I could not run or read it, so I cannot promise a conflict-free merge.

## What is safe to take, and why

| Take | Why | Conflict risk |
|---|---|---|
| `tests/db/security.test.mjs` | Verifies tenant isolation, roles, finance integrity against **any** database that has the same table/function names | none (new file). If names differ, adapt the 15 or so SQL names at the top of each test |
| `db/migrations/…0009`, `…0010` ideas | corrective check removal, export audit | low |
| Immutability triggers, anti-escalation triggers, `invoice_balances` view, `record_payment()` idempotency | strongest finance/RBAC integrity pieces | **medium**: only if the other project lacks them; compare function bodies first |
| `src/components/ui/*`, `src/app/globals.css` tokens, `docs/design-system.md` | design system and animations | medium (class names `.btn`, `.panel`, `.input`, `.badge`, `.data-table` may clash) |
| `public/sw.js` | privacy-safe service worker (caches only static assets) | low |
| `supabase/storage/policies.sql` | tenant-aware Storage policies | low, **unverified** |

## Do NOT do

- Do not run both sets of migrations on the same database. Migration file names (`20260101000001_…`) are sequential, not production timestamps; rename to real Supabase timestamps (`supabase migration new`) before merging.
- Do not copy `db/bootstrap/00_postgres_compat.sql` to Supabase (sandbox only).
- Do not keep `src/lib/auth.ts` in production.

## Contract the app expects from the database

Functions: `is_school_member, has_permission, my_permissions, my_role_keys, my_schools, is_platform_admin, register_school, add_school_member, set_membership_status, platform_set_school_status, platform_list_schools, link_portal_account, correct_attendance, generate_invoices, record_payment, reverse_payment, adjust_invoice, void_invoice, log_export, write_audit`. View: `invoice_balances` (security_invoker). Permission keys: 29, listed in migration 2.

## Swapping in Supabase Auth

1. Replace the six exports of `src/lib/auth.ts` (`createUser, verifyLogin, startSession, endSession, getSessionUserId, getUserEmail`) with `@supabase/ssr` calls; `getSessionUserId()` must return `auth.uid()` from a **verified** session (use `getUser()`, not `getSession()`).
2. Replace `withUser()` in `src/lib/db.ts` with a Supabase client created from the user's session (RLS then applies natively), or keep a direct Postgres connection with `SET LOCAL ROLE authenticated` + `request.jwt.claim.sub` as now.
3. Registration must go through Supabase Auth; the `on_auth_user_created` trigger in migration 1 creates the profile.
4. Delete `LOCAL_DB_BOOTSTRAP`, `AUTH_SECRET`, `COOKIE_INSECURE` and `src/instrumentation*.ts`.

## Manual steps (exact)

**Run the checks locally**
```bash
cd <project folder>
npm install
node scripts/migrate.mjs                      # applies db/migrations to DATABASE_URL (sandbox only)
node --test tests/db/security.test.mjs        # 32 database security tests
node --test tests/unit/lib.test.mjs           # 6 unit tests
npm run build
```
Success looks like `ℹ fail 0` for both test files and a finished build.

**Create the first platform administrator** (after that person has registered an account)
```bash
node scripts/create-platform-admin.mjs person@example.com "Founder"
```
On Supabase run in the SQL editor: `insert into public.platform_admins (user_id, note) select id, 'Founder' from auth.users where email = 'person@example.com';`

**Apply to Supabase** (Dashboard → SQL Editor, or CLI): run migrations 1 → 10 **in order**, then `supabase/storage/policies.sql`. After each, run the verification queries in doc 03. If an error appears, do not drop tables: send me the exact message.

## Not done (honest list)

Batches 9–12 and their pages · timetables · admissions screens (table exists) · document upload and signed URLs · notification bell and message delivery · payment-provider integrations (needs an approved design first) · Supabase Auth, Vercel deployment, backups, monitoring · tests in a real browser, screenshots, formal accessibility audit.
