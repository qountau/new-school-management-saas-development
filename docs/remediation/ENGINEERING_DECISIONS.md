# ShuleDesk Engineering Decisions

**Baseline:** `f8099de25f3453380251e6ecfd1b8df712521c02`

## ED-001 — Preserve the assigned Arena branch

- **Decision:** Continue on `arena/3d0426f8-new-school-management-saas-dev`, fast-forwarding it to verified `origin/master` before new work.
- **Reason:** The execution environment fixes the session branch; switching or creating another branch would detach work from the assignment. The branch remains separate from read-only master for all new commits.
- **Consequence:** Because PR #16 was already merged by another actor, subsequent changes require a new unmerged PR from the same branch after it advances beyond master.

## ED-002 — Do not duplicate Better Auth schema

- **Decision:** Treat the live missing-table report as target/migration/role/contract misalignment until disposable evidence proves a schema defect.
- **Alternatives rejected:** duplicate Better Auth tables, alternate session system, insecure legacy auth, or Production migration from this assignment.
- **Consequence:** The preflight must identify wrong target, missing migration, wrong role, insufficient privilege and exact schema mismatch separately and fail closed.

## ED-003 — Independent tenant boundaries

- **Decision:** Retain authenticated identity, active membership, trusted server school context, application permission checks, restricted database roles, RLS, constraints/functions and transactional concurrency controls as separate layers.
- **Reason:** No frontend filter, hidden input or single authorization layer is sufficient for a multi-school SaaS.
- **Consequence:** Tests must prove denial independently at application and database boundaries, including pooled concurrent requests.

## ED-004 — Immutable migrations and owner-controlled Production

- **Decision:** Never edit migrations 1–58. Add a forward-only migration only after proving a genuine database change is necessary.
- **Reason:** Historical migrations may already be applied and are part of audit evidence.
- **Consequence:** All migration verification uses disposable PostgreSQL. Production migration, data, credential and provider operations are owner-controlled.

## ED-005 — Health means bounded readiness, not provider success

- **Decision:** Health output must distinguish local configuration validity, enabled/disabled state, database/schema readiness and externally verified operation.
- **Reason:** Environment-variable presence, Vercel READY, HTTP submission and schedule declarations do not prove effective delivery or execution.
- **Consequence:** Health remains sanitized and never returns secrets, raw provider failures, URLs or customer data.

## ED-006 — Financial evidence is immutable

- **Decision:** Reversals change accounting effect but retain payment, allocation, receipt and provider evidence.
- **Reason:** Deleting historical allocation rows would weaken auditability even if balances appear correct.
- **Consequence:** Tests assert restored effective balances and retained attributable history.

## ED-007 — Exact-head automation is necessary but not sufficient

- **Decision:** Require local focused/regression checks and exact-head hosted PostgreSQL/browser/quality/security/build checks before requesting review.
- **Reason:** A green build does not establish multi-tenant correctness, governance, provider acceptance or Production health.
- **Consequence:** Independent review and owner-controlled environment evidence remain open after CI passes.

## ED-008 — Align schema through a forward-only adapter-contract migration

- **Decision:** Add migration 59 for the missing Better Auth 1.7.29 `twoFactor.secret` index and derive contract assertions from installed model metadata.
- **Reason:** Historical migrations are immutable, and hard-coded checks had missed an indexed adapter field.
- **Alternatives rejected:** editing migration 1, ignoring adapter metadata, duplicating tables, or broad schema regeneration.
- **Consequence:** Fresh and upgrade migration paths must both pass dynamic unique/index/FK contract tests before AUTH-002 completes.

## ED-009 — Remove implicit PUBLIC execution from SECURITY DEFINER routines

- **Decision:** Revoke PUBLIC execution from all existing public SECURITY DEFINER routines through migration 60 while retaining explicit intended-role grants.
- **Reason:** Catalog verification proved the isolated Better Auth login could otherwise execute 19 unrelated privileged routines through PostgreSQL's implicit PUBLIC grant.
- **Alternatives rejected:** relying only on each routine's internal checks, revoking all public functions (which would break required non-definer pgcrypto calls), or granting Better Auth broad business access.
- **Consequence:** Role tests enforce an exact two-function Better Auth SECURITY DEFINER allowlist; later privileged-function work must use explicit grants.

## Decision log protocol

Add a decision before or with any material architecture, security, data-model, provider-contract or user-visible behavior change. Record rejected alternatives and consequences; do not use this file to retroactively justify an untested shortcut.