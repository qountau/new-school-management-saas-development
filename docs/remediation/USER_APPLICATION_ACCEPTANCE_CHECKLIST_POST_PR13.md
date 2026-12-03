# User application acceptance checklist — current post-PR #14 remediation

Baseline: `e4aac404049e7caf02ad09ca92431b2324d12f68` (57 migrations). This checklist is intentionally unexecuted by the coding agent. Record evidence against an exact candidate SHA using normal Better Auth login, `next build` + `next start`, genuine HTTPS, disposable PostgreSQL, isolated fixtures and local disposable S3. Use visible UI for tested mutations; direct SQL may create prerequisites only.

For each case retain role, timestamp, fixture IDs, before/after database query, browser screenshot/trace, response/error context, reload result and cleanup result. Run every cross-school case with two isolated schools.

## 1. Academics and timetable

- Create year, term, class, stream and subject; attach subject; assign teacher; reload each view.
- Make a year current and then make one of its terms current. Confirm switching years clears the old current term.
- Reject a term outside year dates and reject making a term in a non-current year current.
- Submit foreign year/term/class/stream/subject IDs and confirm no tenant state changes.
- Create and delete timetable slot; reject end time before/equal to start.
- Reject duplicate class/stream period, teacher double-booking, room double-booking (case/space normalized), and a subject not attached to the class.

## 2. Attendance

- Submit whole-class attendance with present/absent/late/excused values and notes; reload and verify exact rows/notes.
- Repeat submission and confirm no duplicate session/records.
- Correct one record with a reason; verify old/new status, actor and audit/history.
- Confirm accountant controls are absent/denied; tamper with foreign class/stream/student/record IDs and verify no changes.

## 3. Exams and results

- Create exam, enter a full subject register and reload exact marks.
- Include one invalid/out-of-range/wrong-student mark in a multi-student submission and verify the entire submission rolls back.
- Transition draft → pending → approved → published with canonical roles; verify unauthorized teacher approval fails.
- Verify ranking and published-only guardian/student visibility; verify post-publication mark edits fail.
- Tamper with foreign exam/subject/student IDs and verify no changes.

## 4. Fees and finance

- Create category/structure/item; generate invoices; verify exact NUMERIC totals, due dates, balances and reload.
- Create installment plan and exercise due/paid/default behavior supported by the UI.
- Record cash and referenced non-cash payments; test idempotency/reference duplication and allocation.
- Verify receipt, payment verification, reversal/refund, invoice adjustment/void and durable audit history with proper role separation.
- Exercise expense create/void and all unauthorized/foreign-ID/invalid-money negatives.

## 5. Online payments

- With a controlled adapter, verify pending, confirmed, failed, stale, mismatch, replay and reconciliation states.
- Verify settlement occurs only from authenticated provider evidence and is idempotent.
- Exercise school and platform unmatched-payment review paths; never label the adapter as real provider evidence.

## 6. Private files

- Reserve, signed-upload, confirm, list, download exact bytes and delete; reload after each transition.
- Reject invalid/expired signature, arbitrary/foreign key, wrong size/hash/type, quota overflow and concurrent confirmation.
- Simulate delete failure and verify retryable durable state and eventual cleanup.

## 7. Communications and support

- Publish announcement; verify recipients and notification rows after reload.
- Mark one/all notifications read and verify durable read timestamps.
- Queue message; exercise controlled dispatch success/failure/retry exhaustion and deduplication.
- Create/reply/resolve support ticket as member; reply from platform UI; verify author/provenance.
- Reject foreign ticket IDs and invalid status transitions.

## 8. Reports and exports

- Download every exposed export with representative filters; verify filename/content type/columns/exact scoped rows.
- Confirm no cross-school rows and verify denied teacher/guardian cases.
- Verify export audit evidence where the product exposes it.

## 9. Platform and MFA

- Enroll real TOTP; test valid/invalid code, replay, recovery-code single use, lockout/rate limit and fresh step-up.
- Verify school roles cannot enter platform routes or invoke platform actions directly.
- Verify sensitive platform mutations require current assurance and create audit rows.

## 10. Staff authorization

- Approve and reject staff requests through native forms; verify membership/role/reason/audit and subsequent login.
- Reject already-reviewed requests, unauthorized reviewer, anti-escalation role assignment and cross-school request IDs.
- Repeat high-impact direct-action tampering for membership, finance, academics, support and platform writes.

## 11. Completion record

- Exact candidate SHA and tree:
- Built artifact/deployment ID:
- Database migration count/checksum:
- Browser/version and HTTPS origin:
- Passed cases:
- Failed cases with issue IDs:
- Evidence archive:
- Independent reviewer:
- Decision: **NOT READY FOR PRODUCTION** until all rows pass and owner evidence/governance/review are complete.
