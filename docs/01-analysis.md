# 01 — Analysis & architecture (first-task deliverables)

> **Historical document — superseded.** The current runtime is Neon PostgreSQL, self-managed Better Auth, Kysely/SQL and private Cloudflare R2. Do not follow Supabase, Drizzle push, or removed bootstrap instructions here. Use `README.md` and `docs/remediation/ENGINEERING_REMEDIATION_REPORT_NEON_BETTER_AUTH_R2_2026-12-02.md`.

State at start: the repository was an empty Next.js 16 + Drizzle + PostgreSQL template (no schema, no pages).
No original "School Management System requirements document" file exists in the repository, so requirements were taken from the master prompt.

## 1. Requirements (summary)
**Functional:** multi-school onboarding · memberships with multiple roles · granular RBAC · academic years/terms/classes/streams/subjects ·
students, guardians, enrolment history, documents · attendance with audited corrections · fees, invoices, payments, receipts, reversals, adjustments, expenses ·
examinations, marks, grading scales, approvals, report cards · staff · announcements · parent & student portals · reports/CSV · platform administration · EN/SW.
**Non-functional:** strict tenant isolation, server-side authorization, audit logging, private document access, money integrity (NUMERIC, idempotency),
accessibility (WCAG 2.2 AA target), responsive/PWA, maintainability, PDPA 2022 awareness.

## 2. Architecture confirmation
Next.js App Router (RSC + Server Actions + Route Handlers) → DAL (`src/lib/dal.ts`, `src/dal/*`) → PostgreSQL. Vercel hosting; database/auth/storage on Supabase **in the target design**.
In this build Postgres is accessed through Drizzle with a local database (see README "Architecture note").

## 3. Technology conflict report
| Prompt | Reality here | Consequence |
|---|---|---|
| Supabase Auth/DB/Storage | no Supabase available | own auth + local Postgres; Phase 2 migrates |
| "No ORM" | environment mandates Drizzle | Drizzle schema is the single source; SQL generated into `drizzle/`; convert to Supabase migrations in Phase 2 |
| RLS as independent layer | not implemented | isolation relies on DAL + composite FKs; **residual risk** until RLS exists |
| Beginner-friendly phased approval | single autonomous run | everything built in one pass; verify each module before real use |

## 4. Module inventory & dependencies
Platform foundation → Roles/Permissions → Onboarding → Academic structure → Students/Guardians → Attendance, Finance, Exams (need students + academic) →
Communication, Reports (need all) → Subscriptions (limits on students/users) → Support/Platform admin.

## 5. Database inventory (all in `src/db/schema.ts`; every tenant table has `school_id`)
Batch 1 `schools, profiles, school_memberships, school_settings, campuses, audit_logs` (+ `sessions`, `platform_admins`) ·
2 `roles, permissions, role_permissions, membership_roles` · 4 `academic_years, terms, classes, streams, subjects, class_subjects, teacher_assignments` ·
5 `students, guardians, student_guardians, student_enrollments, student_documents` (admissions folded into students/enrolments) ·
6 `departments, employees` (`staff_assignments` → `teacher_assignments`) · 7 `attendance_sessions, attendance_records, attendance_corrections` ·
8 `fee_categories, fee_structures, fee_items, invoices, invoice_items, payments, payment_allocations, receipts, payment_reversals, financial_adjustments, expense_categories, expenses` ·
9 `grading_scales, grading_scale_items, examinations, marks, result_approvals` (assessment components and stored report cards **not built**: report cards are rendered from approved marks) ·
10 `announcements` (notifications, templates, logs, parent messages **not built**) · 11 `subscription_plans, school_subscriptions` (subscription payments, usage tracking **not built**) ·
12 `support_tickets` (uploaded_files/system_settings **not built**; platform actions are written to `audit_logs`).

Tenant safety: parents expose `UNIQUE(id, school_id)`; children use composite FKs, e.g. `invoices(student_id, school_id) → students(id, school_id)`.
Verified by `tests/security.mjs` §8.

## 6. ERD (core)
```
schools 1─* school_memberships *─1 profiles        schools 1─* roles 1─* role_permissions *─1 permissions
school_memberships 1─* membership_roles *─1 roles  schools 1─1 school_settings, school_subscriptions
schools 1─* academic_years 1─* terms               classes 1─* streams ; classes *─* subjects (class_subjects)
students 1─* student_enrollments *─1 classes/years ; students *─* guardians (student_guardians) ; guardians.user_id → profiles
students 1─* attendance_records *─1 attendance_sessions(class,date) 1─* … attendance_corrections
fee_structures 1─* fee_items *─1 fee_categories ; fee_structures 1─* invoices(student) 1─* invoice_items
payments(student, idempotency_key) 1─* payment_allocations *─1 invoices ; payments 1─1 receipts ; payments 0..1 payment_reversals
examinations(class, scale) 1─* marks(student, subject) ; grading_scales 1─* grading_scale_items ; examinations 1─* result_approvals
```

## 7. Authorization matrix (permissions → who by default)
| Area | View | Create/Update | Approve / sensitive |
|---|---|---|---|
| Students | owner, head, admin, academic, teacher, accountant, receptionist | create: owner, head, admin, receptionist · update: owner, head, admin | archive: owner, head, admin |
| Attendance | owner, head, admin, academic, teacher, receptionist | record: teacher*, admin, owner, head · correct: owner, head, admin | *teachers only for assigned classes |
| Finance | owner, head, admin(view), accountant | payments/fees/adjust: accountant, owner | refunds & reversals: **owner, headmaster only** |
| Results | owner, head, academic, teacher | marks: teacher (assigned), academic, owner, head | approve/reopen: owner, headmaster |
| Staff | owner, head, admin | admin, owner | — |
| Users/roles | — | admin, owner (cannot grant what they lack) | owner role: owners only |
| Reports export | owner, head, accountant | — | logged in audit |
| Parent/Student | own linked students only: attendance, results (approved), fees, receipts, announcements | — | — |
| Platform | school metadata, subscriptions, tickets, audit action names — **no student/finance records** | status, subscription | separate `platform_admins` table, created only by CLI script |
Roles are editable per school; custom roles supported.

## 8. Onboarding design
`registerAction` / `createSchoolAction` → `onboardSchool()` in **one DB transaction**: reference data → (user) → school → settings → main campus → 9 role templates →
role-permission rows → owner membership → owner role → 30-day trial subscription → default grading scales → audit `school.onboarded`.
The caller supplies no role/membership/platform flag; the owner is always the authenticated or just-created user. Any failure rolls everything back (tested: duplicate email, missing consent).

## 9. Security architecture
* **Auth:** scrypt password hashes; random 256-bit session token, only its SHA-256 stored; HttpOnly, SameSite=Lax, Secure on HTTPS cookie; throttle on failed logins; temporary passwords force change.
* **Tenant resolution:** active school derived server-side from active memberships; the `school` cookie is only a preference and is validated each request.
* **Layers:** `requireSchool/authorize` (membership + school status + subscription state + permission) → DAL queries always filtered by `ctx.school.id` → composite FKs/checks → Zod validation → audit log.
* **Anti-escalation:** cannot assign roles/permissions you do not hold; owner role protected; last owner cannot be removed; platform admin only via CLI.
* **Files:** documents are private, size/type/magic-byte validated, served only through a tenant+permission-checked route with `no-store`, `attachment`, `nosniff`.
* **Exports:** permission-gated, CSV formula-injection neutralised, audited.
* **Headers:** frame denial, nosniff, referrer policy, permissions policy. Service worker never caches authenticated pages.
* **Missing:** database RLS (Phase 2), CSP, password reset by email, MFA, shared rate limiter.

## 10. Roadmap
Done in this pass: batches 1–3, 4–9 (core), 10–12 (partial). **Phase 2:** Supabase Auth + numbered SQL migrations + RLS + Storage + re-run tenant tests.
**Phase 3:** notifications (SMS/email provider layer with verified delivery status), parent messaging, timetables, assessment components, stored report cards.
**Phase 4:** subscription payments & usage tracking, payment-provider integration design (M-Pesa/Tigo/Airtel) — requires your approval first.

## 11. Testing strategy
Static: `tsc`, `next build`. Dynamic: `tests/security.mjs` (HTTP + DB). Manual checklist for UI-only flows in `docs/CHECKPOINT.md`.
Phase 2 adds RLS tests that run SQL as different Postgres roles with simulated JWT claims.

## 12. Risk register
| Risk | Impact | Mitigation / status |
|---|---|---|
| No RLS yet | a DAL bug could cross tenants | composite FKs limit blast radius; add RLS (Phase 2); keep isolation tests in CI |
| Own auth instead of Supabase | credential-handling burden | scrypt + hashed sessions; migrate to Supabase Auth |
| Documents in DB | database growth | 3 MB limit; move to Storage |
| In-memory login throttle | bypass across instances | shared store before scale-out |
| Untested UI flows (invoice generation, reversal, portal accounts, document upload) | defects | manual checklist; add tests |
| Legal (PDPA registration, retention, children's data) | non-compliance | needs a qualified Tanzanian professional — not certified here |
| Placeholder plan prices | commercial error | edit `PLANS` before launch |
| Free-tier hosting | availability/backup limits | budget Vercel Pro + Supabase Pro + backups for production |
