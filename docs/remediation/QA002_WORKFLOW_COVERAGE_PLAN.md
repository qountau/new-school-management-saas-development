# QA-002 production-browser workflow coverage plan

> **Current audit status — 3 December 2026**
>
> This remains a plan, not a pass report. Audited `master` is `4c969a687fc2c23f0d9f26091f2b009a8a15f745`. PR #12 head `acba472319aad06945c14cd77fd98645e482b3c8` passed all 20 browser tests in runs `47049939005` and `47050250674`; post-merge master run `47050860663` passed 19/20 because the file test aborted its own delete action before reload. Remediation head `56e66df7d1b450ecfcb47d4d90f2f930fc7d1104` corrected that race and passed 20/20 in runs `47053198579` and `47053201389`. The suite still does not close all operation/negative rows below, especially academic entity relationships, attendance correction/audit, exam approval/publication/role visibility, complete fee/invoice/installment/reversal flows, controlled provider/unmatched-payment states, communications retry/deduplication, recovery-code/replay/lockout browser paths and high-impact direct-action tenant tampering. QA-002 is **OPEN** and the release is **NOT READY FOR PRODUCTION**.

Baseline inspected: merged `master` `3cc2b603f563c08860da488737433cd6e3dcae48` (3 December 2026 audit baseline). Migration inventory: 55 immutable files; aggregate content SHA-256 `bdd218687ff9bf063fd764561eaa5541b60c649c32bfb5613305d2853e443425`. Inventory at baseline: 79 App Router pages/handlers, 26 server-action modules, 20 DAL files, two workflows.

This is an execution plan and evidence matrix, not a claim that route loading equals workflow acceptance. Every mutation case below uses normal Better Auth browser login over the production-built HTTPS harness, operates through visible UI, checks PostgreSQL persistence, reloads, and checks visible state. Direct database fixture insertion is limited to deterministic prerequisites and never establishes a browser session or bypasses an application mutation under test.

## Fixture and isolation strategy

- One disposable PostgreSQL service per hosted browser job, freshly migrated with all 56 migrations on this remediation branch (55 at the audited master baseline plus the forward-only SUP-002 policy migration).
- Deterministic identities: owner, school administrator, headmaster, academic officer, teacher, accountant, receptionist, guardian, linked student, platform administrator, staff joiner and rejected applicant.
- Two schools provide tenant-tampering targets. Canonical roles and permissions come from `register_school`; fixture code does not grant invented permissions.
- Shared prerequisite records use stable `E2E-*` names: current year/term, class/stream/subject, teacher assignment, enrolled students, guardian relationship, invoice, expense category, provider-order evidence, and support baseline.
- Browser specs create uniquely named records in their own feature domain and query by those names. No spec depends on a mutation performed by another spec.
- Global teardown restores the only global registration toggle. PostgreSQL and local object storage are disposable job services.
- Private-file browser acceptance uses the existing minimal S3-compatible fixture behind the same ephemeral HTTPS origin. No Cloudflare or Production bucket is contacted.
- Payment/SMS tests use repository-controlled provider doubles or verify pending/failed behavior without synthesizing provider confirmation. No real payment, email or SMS is sent.

## Current implementation status

| Domain | Current status | Executed browser evidence | Remaining repository-automatable depth |
|---|---|---|---|
| Academics/timetable | PARTIAL | Subject create and slot create/duplicate in `academics-timetable.spec.ts` | Year/term/class/stream UI lifecycle; slot edit/delete and teacher/room/cross-tenant conflicts |
| Attendance | PARTIAL | Teacher submission/reload and accountant denial in `attendance-exams.spec.ts` | Whole-class batch, correction/reason/audit, foreign-class tampering |
| Exams/results | PARTIAL | Exam create and valid/out-of-range marks in `attendance-exams.spec.ts` | Submit/approve/publish, ranking, guardian/student visibility, post-publish and tenant negatives |
| Fees/finance | PARTIAL | Manual payment/allocation and expense create/void in `finance-lifecycle.spec.ts` | Fee setup, invoice generation, installments, receipt/reversal/refund/unmatched workflows and broader negatives |
| Online payment | PARTIAL | Unauthorized, malformed and stale-token no-side-effect paths in `payments-storage.spec.ts` | Controlled provider pending/confirmed/failed/mismatch/replay/reconciliation UI paths |
| Private files | PARTIAL | UI upload, exact metadata/bytes, denial and delete lifecycle in `payments-storage.spec.ts` | Invalid/expired/mismatch/quota/concurrent confirmation and failed-delete retry browser paths; real R2 remains owner-only |
| Communications | PARTIAL | Announcement publish and queued SMS in `communications-support.spec.ts` | Draft, notification read state, dispatch success/failure/retry/deduplication |
| Support | PARTIAL | Member create/reply/author/reload/resolve in `communications-support.spec.ts` | Platform-side reply UI and invalid transition/direct tenant negatives |
| Reports/exports | PARTIAL | Student CSV scope and denial in `communications-support.spec.ts` | Other exposed exports, exact filters/content and audit evidence |
| Platform/MFA | PARTIAL | Real TOTP enrollment and invalid code in `platform-mfa.spec.ts` | Recovery-code single use, replay/lockout, fresh step-up and sensitive action enforcement |
| Staff authorization | PARTIAL | Approval/rejection, checkout negatives and route matrix in `role-authorization.spec.ts` | Already-reviewed, direct cross-school, reviewer-role and additional high-impact write negatives |

`PARTIAL` never means resolved. A row becomes complete only after its missing operations have exact hosted production-built HTTPS evidence with persistence, reload and authorization assertions.

## Execution-path and coverage matrix

| Area/routes | UI operation and canonical path | Allowed role | Negative boundary | Durable/reload assertion | Focused spec |
|---|---|---|---|---|---|
| `/academics` | Add year/term/class/stream/subject; dialog → server action → `requireSchool(academics.manage)` → `mutate/withUser` → tenant tables | owner, school admin, headmaster, academic officer | teacher control absent; invalid dates; foreign class/subject rejected by composite tenant keys/RLS | exact scoped rows and reload-visible labels; no foreign-school mutation | `academics-timetable.spec.ts` |
| `/timetable` | Add/remove slot → `saveSlotAction` → restricted transaction → `timetable_slots` uniqueness | owner/admin/academic manager | teacher read-only; duplicate period/teacher/room conflict; foreign IDs | exact slot row, conflict leaves one row, reload renders slot | `academics-timetable.spec.ts` |
| `/attendance`, `/attendance/take` | Select class/date and bulk submit → `saveAttendanceAction` → `saveAttendance` | teacher/headmaster | accountant denied; repeated submit; foreign class; correction permission/reason | per-student status, summary and reload-submitted state; correction audit/history | `attendance-exams.spec.ts` |
| `/exams`, `/exams/entry`, `/exams/[id]` | Create exam, enter marks, transition/publish → canonical SQL functions | academic officer/teacher for marks; headmaster approval | out-of-range mark; wrong student/subject/exam; teacher cannot approve | exam/mark/status rows, canonical grade result and entitled reload visibility | `attendance-exams.spec.ts` |
| `/finance/fees`, invoices/balances | Create category/structure/item and generate invoice → finance actions → canonical invoice functions | owner/accountant as permissioned | teacher denied; invalid money; foreign structure/student | exact NUMERIC item/invoice/balance and reload-visible invoice | `finance-lifecycle.spec.ts` |
| `/finance/payments/new`, payment detail | Record referenced payment → `record_payment`; verify/reverse only where authorized | accountant; owner/headmaster verification per role | duplicate reference/idempotency, overpayment, wrong invoice/tenant, unauthorized reverse | one payment/receipt/allocation, exact balance and history after reload | `finance-lifecycle.spec.ts` |
| expenses/installments | Add expense/category and plan through existing dialogs/actions | accountant | teacher denied; invalid amount/date; foreign invoice | exact expense/plan row and reload-visible state; void history where exposed | `finance-lifecycle.spec.ts` |
| online payment/status/webhook/unmatched routes | Create pending order; controlled provider evidence; review exact unmatched evidence | accountant/owner/platform admin as implemented | replay, mismatch, stale token, unauthorized/cross-school | no settlement without verified evidence; idempotent exact payment/review rows | `payments-storage.spec.ts` plus DB/provider suites |
| `/files`, `/api/files/[id]` | Reserve, signed PUT, confirm/HEAD, list/download/delete | owner/admin with documents permissions | teacher/accountant denial as applicable; arbitrary/foreign key; wrong size/hash | one file row/object, exact bytes, reload listing, deletion/retry state | `payments-storage.spec.ts` plus storage suite |
| `/announcements` | Publish announcement → notify recipients | headmaster/admin | teacher controls absent; invalid body; foreign ID | announcement plus notification rows; visible after reload | `communications-support.spec.ts` |
| `/messages`, `/notifications`, SMS cron | Compose queued message; mark notification read; controlled dispatch failure/retry | headmaster/admin | teacher/foreign student denied; duplicate dispatch | scoped outbox/notification/read state and retry counters | `communications-support.spec.ts` plus worker tests |
| `/support`, `/support/[id]` | Create/reply/resolve ticket | any school member for own school | foreign ticket ID/RLS; invalid body | ticket/reply/status history after reload | `communications-support.spec.ts` |
| `/reports`, `/api/export/[kind]` | Open report and download scoped CSV | report/export roles | teacher/guardian denial; cross-school data absence | response headers/body and export audit row contain only school fixture | `communications-support.spec.ts` |
| `/platform/**`, `/settings/**`, auth MFA | enroll TOTP, challenge/replay/recovery, fresh-session platform boundary | platform admin | school roles denied; invalid/replayed code | persistent MFA/recovery/audit state; sensitive route requires assurance | `platform-mfa.spec.ts` plus auth integration |
| staff requests | Native approve/reject forms → Next action → permission → restricted context → canonical SQL | owner/admin with `members.manage` and assignable role | unauthorized/cross-school/invalid/already reviewed/anti-escalation | real POST for each action, one membership/role/audit, reason, reload/login | `role-authorization.spec.ts` |

## Provider and Production boundaries

Repository closure does not establish provider or Production acceptance. Real Neon/Vercel/SMTP/R2/AzamPay/Beem/scheduled-worker operations remain `BLOCKED — OWNER ACTION REQUIRED` until an owner executes the separate checklist in `FINAL_RELEASE_READINESS_CHECKLIST_2026-12-02.md`. CI may use disposable PostgreSQL, local SMTP/S3, and controlled provider doubles only. It must not create synthetic Production success evidence.

## Planned files

- Extend `tests/e2e/fixture.ts`, `global-setup.mts`, `global-teardown.mts` and add `helpers.ts`.
- Add focused specs: `academics-timetable.spec.ts`, `attendance-exams.spec.ts`, `finance-lifecycle.spec.ts`, `payments-storage.spec.ts`, `communications-support.spec.ts`, `platform-mfa.spec.ts`.
- Preserve and narrowly strengthen `auth-feature.spec.ts` and `role-authorization.spec.ts`.
- Extend `scripts/e2e-production-server.mjs` only for disposable local S3 transport if required.
- Update `.github/workflows/ci.yml` only for immutable Node 24 action runtimes and reliable acceptance execution; retain all independent jobs and fail-closed aggregate.
- Reconcile the eight active remediation reports after exact-head execution.

## Exit evidence

QA-002 can be `RESOLVED` only when every row above has executed production-built HTTPS browser evidence, persisted/reload assertions and relevant authorization/tenant negatives. A route matrix, test discovery, DB-only tests, one hosted pass, Preview deployment or build does not close QA-002.
