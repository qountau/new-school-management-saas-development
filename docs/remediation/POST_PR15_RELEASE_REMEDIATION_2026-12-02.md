# Post-PR #15 Release Remediation Report

**Authoritative repository report for the remediation branch after master `1691ebd494fe693115baa0613a2df9d2c4757861` (PR #15).**

**Verified implementation revision:** `1bfe0c6` (PR #16 candidate).

**Master tree:** `d41fc96af20b3d06f19c601a6a567ca241b34052`  
**Migration inventory:** 58 immutable forward-only migrations. No migration was added or edited by this remediation.  
**Decision:** **READY FOR INDEPENDENT REVIEW — NOT READY FOR PRODUCTION**.

This report supersedes active release conclusions only. It does not rewrite or erase the dated PR #11–#15 reports, evidence, warnings, or the fact that those changes were merged without a recorded independent review.

## Remediation completed

### DOC-005 — active-document reconciliation

`README.md`, the active audit/baseline/checklist documents, master issue register, traceability matrix, QA-002 plan, and owner/user evidence templates now identify PR #15's merge commit, tree, 58-migration inventory, candidate runs `47063561435` and `47064001648`, and post-merge run `47065029004`. Historical chronology remains in place.

### DB-TEST-001 — PostgreSQL academic invariants

PR #15's `tests/db/academic-workflows.test.mjs` remains the authoritative restricted-role PostgreSQL integration suite. It proves half-open timetable interval behavior (including adjacency, class/stream, teacher, normalized-room, time-only updates, and concurrent writers) and deterministic two-connection locking for current academic years/terms and parent date edits. Migrations 57 and 58 were not modified or duplicated.

### PAY-002 — fail-closed token expiry

The AzamPay client no longer assumes a 55-minute token lifetime. A successful token response must carry an explicit parseable ISO expiry that is in the future beyond the cache skew. Missing, malformed, expired, or unusable expiry fails closed and is never cached.

### PAY-003 — explicit environment separation

Platform settlement configuration requires `PLATFORM_AZAMPAY_ENVIRONMENT` to be exactly `sandbox` or `production`, together with the complete platform credential set. Missing or invalid configuration cannot silently select sandbox.

### PAY-004 — runtime schemas and transaction identity

Token, checkout, and transaction-status responses are parsed as untrusted runtime data. Malformed checkout success, empty or ambiguous status responses, missing identifiers, and non-exact transaction-reference matches are rejected. Settlement retains the existing exact amount/currency, one-time token, role, idempotency, and database controls.

### Expanded browser/database acceptance

The finance and authorization Playwright suites now exercise:

- a partial payment and balance reduction;
- authorized reversal, balance restoration, and retained allocation audit history;
- one browser-recorded payment allocated across multiple invoices;
- rejection of visible fee-item mutation after issuance, with database history unchanged; and
- guardian child visibility immediately revoked and restored through the application flow.

These are disposable PostgreSQL/browser acceptance tests. They are not evidence of Production operations or real-provider acceptance.

## Local validation

The implementation revision passed on 2026-12-02:

- `npm run typecheck`;
- `npm run lint`;
- `npm test`: 218 passed, 0 failed, 0 skipped; and
- `git diff --check`.

Hosted workflow run `47071491552` passed all required jobs for implementation revision `1bfe0c6`, including Quality, Production build, Security and repository policy, Database and identity, and Production browser acceptance (24 Playwright cases). The database job exercised the existing academic concurrency suite against disposable PostgreSQL; the browser job exercised the expanded finance and guardian lifecycles against disposable PostgreSQL and Chromium. The report-only revision that records this result must also retain green required checks before review.

## Open gates

The following remain separate and open:

- independent human review and merge approval;
- GOV-001/GOV-002 branch/ruleset evidence;
- QA-002's remaining workflow breadth;
- Neon production identity, recovery, privileges, and restore evidence;
- Vercel exact deployment health, environment scope/value, access, and rollback evidence;
- real AzamPay and Beem acceptance;
- real private-R2 upload/download/deletion acceptance;
- scheduler execution, overlap, alerting, and monitoring evidence;
- SMTP delivery and operator MFA acceptance.

A green workflow, mocked HTTP response, declared schedule, deployment state label, or environment-variable name does not close any owner-controlled gate.

## Release classification

**READY FOR INDEPENDENT REVIEW — NOT READY FOR PRODUCTION.**

If exact-head hosted validation fails, the classification returns to **BLOCKED — NOT READY FOR PRODUCTION** until corrected and rerun. Production release remains prohibited until the issue register, independent review, governance, QA, and owner-controlled acceptance gates are closed with attributable evidence.
