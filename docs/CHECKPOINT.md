# Checkpoint — Phase 1 (foundation + core modules)

> **Historical document — superseded.** The current runtime is Neon PostgreSQL, self-managed Better Auth, Kysely/SQL and private Cloudflare R2. Do not follow Supabase, Drizzle push, or removed bootstrap instructions here. Use `README.md` and `docs/remediation/ENGINEERING_REMEDIATION_REPORT_NEON_BETTER_AUTH_R2_2026-12-02.md`.

## Completed (actually implemented)
* **Platform foundation (batch 1–3):** schools, profiles, sessions, memberships, settings, campuses, audit log; roles/permissions with 28 permissions and 9 role templates;
  atomic onboarding transaction; anti-escalation rules; platform administrators in a separate table (CLI-created only).
* **Academic structure (4):** years (one current), terms, classes (one-click Standard I–VII / Form I–VI), streams, subjects, class-subjects, teacher assignments.
* **Students (5):** guided admission form, auto admission numbers, class/stream placement, guardians, enrolment history, private documents, parent/student portal logins, status changes, subscription student limit.
* **Staff (6):** departments, employees, status. **Attendance (7):** register UI, assigned-teacher rule, audited corrections, reports, absence monitoring.
* **Finance (8):** categories, structures, bulk invoice generation, two-step payment entry with idempotency, FIFO allocation, receipts (print/PDF via browser), reversals/refunds, adjustments, expenses, balances, CSV export.
* **Exams (9):** examinations, marks entry (assigned teachers), configurable grading scales, submit → approve → reopen workflow, rankings, printable report cards.
* **Communication (10):** announcements by audience (no SMS/email). **Subscriptions (11):** plans, trial, limits, read-only on expiry, platform-controlled status. **Support (12):** tickets, platform audit view.
* **UI:** design system, responsive shell, role-specific dashboards (management, headmaster, finance, teacher, family), charts from real data, EN/SW, PWA (manifest, offline page, service worker).

## Files
`src/` (≈ 120 files), `scripts/create-platform-admin.mjs`, `tests/security.mjs`, `drizzle/0000_initial_schema.sql`, `docs/*`, `README.md`.

## Database changes
Schema applied with `drizzle-kit push` to the local `app_db` (verified: all tables created). Generated SQL: `drizzle/0000_initial_schema.sql`.
Development database contains **no fake data** (0 schools, 0 users).

## Tests performed (actual results)
* `next typegen`, `tsc --noEmit`, `next build`: pass.
* `tests/security.mjs` against a throw-away `app_test` database, real production server: **61 passed, 0 failed**. Covered:
  atomic onboarding (+ rollback on duplicate email / missing consent) · School A vs B isolation for pages, documents, lists and CSV export ·
  forged `school` cookie · user without membership · unauthenticated access · owner ≠ platform admin · teacher blocked from finance/users/export ·
  parent limited to own child (pages, list, receipts, documents) · server actions refused for wrong role or wrong tenant ·
  admission, attendance, marks · payments: allocation, receipt, duplicate submission, overpayment, exact decimals · composite-FK / check / unique constraints ·
  suspended school blocked while School A stays available.
* Route smoke test: every page rendered without server error for owner, platform admin, headmaster, administrator, accountant, receptionist, academic officer, teacher and parent
  (this found and fixed one real bug in the balances report).

## Security review
Implemented: server-side tenant resolution, per-request permission checks, composite tenant FKs, Zod validation, audit log, private document route, CSV injection guard, security headers, hashed passwords/sessions.
**Remaining risks:** no PostgreSQL RLS; no CSP; no password reset/MFA; in-memory login throttle; documents stored in DB. Legal compliance is **not** certified.

## Not verified / not tested yet
Invoice generation, payment reversal, adjustments, portal-account creation, document upload/download of real files, grading-scale creation and role editing through the UI (they type-check, build and share tested helpers, but were not driven end-to-end).
Visual QA: no screenshots could be produced here; verify on real phones, tablets and desktop. Accessibility audit and Kiswahili review by a native speaker are outstanding.

### Manual verification checklist (10 minutes)
1. Register a school → Academic structure: add year, term, "Add Standard I–VII", a subject. 2. Admit a student.
3. Finance → Fee categories → Fee structure → Add item → Generate invoices. 4. Payments → record a part-payment → open receipt → Print.
5. Payments → reverse it (owner) → check the invoice balance returned. 6. Students → Guardians → Create login → sign in as the parent on a phone.
7. Exams → create, set marks, submit, approve → open the report card. 8. Switch language to Kiswahili on every page you use.

## Manual actions for you
1. `npm install`, set `DATABASE_URL`, `npx drizzle-kit push`. 2. Create the platform admin with the script in the README. 3. Decide on Phase 2 (Supabase + RLS) and approve it.

## Next phase (needs your approval)
**Phase 2 — Supabase + RLS:** create a Supabase project, port the schema to numbered SQL migrations, add RLS policies and `app` helper functions
(`is_member(school_id)`, `has_permission(school_id, key)`), switch auth and storage, re-run `tests/security.mjs` plus new SQL-level RLS tests.
