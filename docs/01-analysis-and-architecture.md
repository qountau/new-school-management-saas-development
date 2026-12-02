# 01 — Analysis and architecture

> **Historical document — superseded.** The current runtime is Neon PostgreSQL, self-managed Better Auth, Kysely/SQL and private Cloudflare R2. Do not follow Supabase, Drizzle push, or removed bootstrap instructions here. Use `README.md` and `docs/remediation/ENGINEERING_REMEDIATION_REPORT_NEON_BETTER_AUTH_R2_2026-12-02.md`.

Status legend: **Built & verified** (executed and tested in this repository) · **Built, unverified** (code exists, could not be executed here) · **Planned** (not started).

## 1. Requirements analysis (summary)

**Functional.** Multi-tenant school SaaS for Tanzanian private primary/secondary schools: school onboarding; RBAC with per-school roles; academic structure; students, guardians and enrolment; staff; attendance with audited corrections; finance (fees, invoices, payments, receipts, reversals, adjustments, expenses); examinations; communication; subscriptions; parent and student portals; reports and CSV export; platform administration; English and Kiswahili; PWA.

**Non-functional.** Strict tenant isolation enforced by PostgreSQL RLS (independent of application checks); integrity of money (NUMERIC, idempotency, append-only history); privacy of children's data (PDPA 2022 — legal confirmation needed, see doc 03); auditability; accessibility (WCAG 2.2 AA target); responsive/PWA; maintainability (typed code, SQL migrations as the schema of record).

## 2. Architecture confirmation

| Layer | Approved | In this repository |
|---|---|---|
| App | Next.js App Router, TypeScript, Tailwind | Next.js 16, React 19, Tailwind 4 — **built & verified** |
| DB / schema | Supabase PostgreSQL, SQL migrations authoritative, RLS | `db/migrations/*.sql` applied and tested on PostgreSQL 15 — **built & verified** (not yet run on a real Supabase project) |
| Auth | Supabase Auth | Implemented with `@supabase/ssr`; Production refuses the local adapter. The local scrypt adapter remains only for disposable tests. Live provider configuration/Preview verification is still an owner action. |
| Data access | Server-side DAL, user session + RLS | `src/dal/*` runs every query inside `withUser()` = `SET LOCAL ROLE authenticated` + JWT subject, so RLS applies exactly as under Supabase — **verified** |
| Storage | Private buckets + tenant policies | Metadata table + path CHECK built; bucket policies in `supabase/storage/policies.sql` — **built, unverified** |
| Hosting | Vercel + Supabase | Not deployed |

## 3. Technology conflict report

1. **Supabase unavailable in the sandbox** → local PostgreSQL + a minimal shim (`db/bootstrap/00_postgres_compat.sql`, creates `anon/authenticated/service_role`, `auth.users`, `auth.uid()`). The shim is sandbox-only and is never part of `db/migrations`. Consequence: Supabase-specific behaviour (GoTrue, PostgREST, Storage API) is untested.
2. **Auth adapter** → `src/lib/auth.ts` uses `@supabase/ssr` in Production while preserving the same application-facing contract; `src/proxy.ts` refreshes secure provider sessions.
3. **Template ships Drizzle** (`src/db`, `drizzle.config.json`). The prompt forbids a second schema source. Drizzle is **not used for any table**; `drizzle.config.json` has `tablesFilter` pointing at nothing so `drizzle-kit push` cannot alter or drop our tables. `src/db/index.ts` is only used as the `pg` pool and for the health check.
4. **`package.json` was not edited manually** (platform rule), so there are no npm scripts for tests/migrations; use the commands in the README.

## 4. Module inventory

| Module | Pages | Depends on |
|---|---|---|
| Platform administration | `/platform` | Batch 3 functions |
| School management | `/settings`, `/settings/members`, `/onboarding` | B1–B3 |
| Academic | `/academics` | B4 |
| Students & guardians | `/students`, `/students/new`, `/students/[id]` (7 tabs) | B4, B5 |
| Attendance | `/attendance`, `/attendance/take` | B4, B5, B7 |
| Finance | `/finance` + `fees, invoices, invoices/[id], payments, payments/new, payments/[id] (receipt), balances, expenses` | B4, B5, B8 |
| Staff | `/staff` | B6 |
| Reports & export | `/reports`, `/api/export/[kind]` | B5, B7, B8 |
| Audit | `/audit` | B1, B2 |
| Dashboards (owner, headmaster/staff, finance, teacher, parent) | `/dashboard` | all of the above |
| Examinations, communication, subscriptions, support, timetables | — | **Planned** (B9–B12) |

## 5. Database inventory (built)

All tables carry `school_id` (except reference/platform tables) and have RLS enabled.

| Batch | Tables | Notes |
|---|---|---|
| 1 | `schools, profiles, school_memberships, school_settings, campuses, audit_logs` | `audit_logs` append-only; read only with `audit.view` |
| 2 | `permissions` (global catalogue, 29 keys), `roles, role_permissions, membership_roles` | composite FKs; anti-escalation triggers |
| 3 | `platform_admins` + functions `register_school, add_school_member, set_membership_status, platform_set_school_status, platform_list_schools, my_schools` | `platform_admins` unreachable by API roles |
| 4 | `academic_years, terms, classes, streams, subjects, class_subjects, teacher_assignments` | stream ∈ class ∈ school proven by composite FK |
| 5 | `students, guardians, student_guardians, admissions, student_enrollments, student_documents` | guardian link drives parent access |
| 6 | `departments, employees, staff_assignments` | |
| 7 | `attendance_sessions, attendance_records, attendance_corrections` | records insert-only; `correct_attendance()` |
| 8 | `fee_categories, fee_structures, fee_items, invoices, invoice_items, payments, payment_allocations, receipts, payment_reversals, expense_categories, expenses, financial_adjustments` + view `invoice_balances` | `NUMERIC(14,2)`; `record_payment()` idempotent |
| 9 (corrective) | — | drops an over-strict `due_on >= issued_on` check found by tests |
| 10 | `log_export()` | export audit trail |

Planned: B9 `examinations … report_cards`, B10 `announcements … parent_messages`, B11 `subscription_plans … usage_tracking`, B12 `uploaded_files, support_tickets, system_settings, platform_audit_logs`.

## 6. ERD (built tables)

```mermaid
erDiagram
  schools ||--|| school_settings : has
  schools ||--o{ campuses : has
  schools ||--o{ school_memberships : has
  auth_users ||--o{ school_memberships : "belongs to"
  school_memberships ||--o{ membership_roles : has
  roles ||--o{ membership_roles : "assigned via"
  roles ||--o{ role_permissions : grants
  permissions ||--o{ role_permissions : "is granted"
  schools ||--o{ roles : defines
  schools ||--o{ academic_years : has
  academic_years ||--o{ terms : has
  schools ||--o{ classes : has
  classes ||--o{ streams : has
  classes ||--o{ class_subjects : teaches
  subjects ||--o{ class_subjects : "taught in"
  school_memberships ||--o{ teacher_assignments : "teaches via"
  schools ||--o{ students : enrols
  students ||--o{ student_guardians : has
  guardians ||--o{ student_guardians : "linked by"
  students ||--o{ student_enrollments : "placed by"
  students ||--o{ student_documents : owns
  students ||--o{ attendance_records : has
  attendance_sessions ||--o{ attendance_records : contains
  attendance_records ||--o{ attendance_corrections : "corrected by"
  fee_structures ||--o{ fee_items : contains
  students ||--o{ invoices : billed
  invoices ||--o{ invoice_items : lists
  invoices ||--o{ financial_adjustments : adjusted
  students ||--o{ payments : makes
  payments ||--o{ payment_allocations : "split into"
  invoices ||--o{ payment_allocations : "settled by"
  payments ||--|| receipts : issues
  payments ||--o| payment_reversals : "reversed by"
  expense_categories ||--o{ expenses : groups
```

## 7. RLS and authorization matrix (as implemented and tested)

| Data | Read | Create | Update | Delete | Special |
|---|---|---|---|---|---|
| School profile | any active member | RPC only | `settings.manage` (name/contact columns only) | never | status only by platform admin |
| Memberships | self; `members.manage` | RPC `add_school_member` | RPC `set_membership_status` | never | last owner protected |
| Roles / permissions | members | `roles.manage` | `roles.manage`, non-system | `roles.manage`, non-system, unused | cannot grant permissions you lack |
| Academic structure | any active member | `academics.manage` | same | same | |
| Students | `students.view`; guardian of; own (portal on) | `students.create` | `students.update` (status needs `students.archive`) | never | |
| Guardians | `students.view`/`guardians.manage`; self | `guardians.manage` | same | — | |
| Documents (metadata) | `documents.view` | `documents.manage` | — | `documents.manage` | path must start with school id |
| Attendance | `attendance.view`; guardian/student own | `attendance.record` | only via `correct_attendance` (`attendance.correct`) | never | |
| Invoices / payments / receipts | `finance.view`; guardian of student | RPC (`finance.manage_fees` / `finance.record_payment`) | status change by RPC only | never | reversal needs `finance.approve_refund` |
| Expenses | `finance.view`/`manage_expenses` | `finance.manage_expenses` | void only | never | |
| Employees | `staff.view` | `staff.manage` | same | same | |
| Audit log | `audit.view` | triggers/RPC only | never | never | append-only |
| CSV export | `reports.export` + domain permission | — | — | — | each export audited |
| Platform admin | school metadata only | operator script | — | — | no student/finance access |

Export permission is `reports.export` AND the domain permission (e.g. `finance.view`).

## 8. Onboarding design

`register_school()` is a single `SECURITY DEFINER` function = one transaction: validates `auth.uid()`, name/slug/type, abuse limit (5 schools per account) → inserts school, settings, main campus → creates 9 default roles with permission sets → creates the caller's membership with the School Owner role → writes the audit event. Any failure rolls back everything (tested: a duplicate slug leaves no rows). The caller cannot choose a role or status; `platform_admins` is untouched, so owners never become platform admins (tested).

## 9. Security architecture

Defence in depth: (1) authenticated session; (2) server-derived active school (cookie is only a hint, validated by the database); (3) application permission check in the DAL (`need()`); (4) **RLS** on every table with membership + permission helpers that also require an *active school*; (5) column-level grants and triggers (immutable financial rows, anti-escalation); (6) validation (zod + CHECK constraints); (7) audit logging with no personal values. Default privileges are revoked so a new table is never exposed by accident. Details: doc 03.

## 10. Roadmap

Done: B1–B8 + core app. Next, each needing your approval: **B9** examinations/results/report cards → **B10** communication (provider layer, delivery status only when the provider confirms) → **B11** subscriptions (server-enforced limits) → **B12** supporting systems; then Supabase Auth swap, Storage verification, deployment.

## 11. Testing strategy

- `tests/db/security.test.mjs` — 32 database tests in one rolled-back transaction: onboarding atomicity, School A/B isolation, no-membership, suspended school/membership, parent isolation, teacher cannot do finance, owner ≠ platform admin, role escalation, audit immutability, attendance corrections, idempotent payments, overpayment, reversal, immutability, overdue logic.
- `tests/unit/lib.test.mjs` — formatting, phone, CSV injection, slugs.
- Smoke-tested through a running production server on a throw-away database: every page for owner/accountant/teacher/parent, denial behaviour, registration → onboarding → login, tampered session cookie.
- **Not done:** browser-level UI tests, screenshots, automated accessibility audit, load tests.

## 12. Risk register

| # | Risk | Impact | Mitigation / status |
|---|---|---|---|
| 1 | Auth adapter differs from Supabase Auth | session/security behaviour differs in production | swap one file; re-run smoke test and DB tests on Supabase |
| 2 | RLS verified on plain PostgreSQL, not on Supabase | policy/role differences | run `tests/db` against a Supabase project (uses `authenticated` role + `request.jwt.claim.sub`) |
| 3 | Merge conflicts with the other project's schema | duplicated/incompatible tables | see doc 02 |
| 4 | Teacher scoping | any teacher with `attendance.record` can record any class | add assignment-based policy (planned) |
| 5 | Overpayment/advance fees unsupported | cash received beyond balance must be recorded separately | explicit decision needed |
| 6 | Error tracking, backups, monitoring absent | operational blind spots | plan before launch |
| 7 | PDPA compliance not certified | legal | needs a qualified Tanzanian lawyer (doc 03) |
| 8 | In-memory login throttling is per instance | weak behind many instances | Supabase Auth rate limits replace it |
