> **Current audit status — 3 December 2026**
>
> Current audited `master` is `4c969a687fc2c23f0d9f26091f2b009a8a15f745`, the merge commit for PR #12 (head `acba472319aad06945c14cd77fd98645e482b3c8`, merged `2026-12-03T06:32:46Z`; no formal review submissions). PR #12 head passed all mandatory jobs twice in runs `47049939005` and `47050250674`. Post-merge master run `47050860663` passed four independent jobs but failed Production browser acceptance 19/20 and `Required checks` because the file test reloaded while its delete server-action POST was in flight. Remediation implementation head `56e66df7d1b450ecfcb47d4d90f2f930fc7d1104` adds deterministic action completion and a forward-only support-reply identity policy and passed every mandatory job in runs `47053198579` and `47053201389`. This documentation reconciliation follows without application/test/config changes. QA-002, GOV-002, independent review and all owner-controlled Production/provider gates remain open. Decision: **NOT READY FOR PRODUCTION**.

# Owner release checklist — 2026-12-02

## GOV-002 authorized GitHub-owner checklist

- [ ] Export or screenshot the active `master` ruleset/classic protection without secrets; integration results `[]` and HTTP 403 are inconclusive.
- [ ] Require the `Required checks` aggregate from `.github/workflows/ci.yml` before merge.
- [ ] Require at least one independent human approval after the final code change and dismiss stale approvals after later commits.
- [ ] Block force pushes and branch deletion on `master`.
- [ ] Inventory every bypass actor/team/app, document the business reason and prove bypass events are retained in the repository audit log.
- [ ] In a disposable verification PR, prove failed, cancelled, skipped and missing browser/aggregate checks cannot merge through the normal path.
- [ ] Retain the non-secret rule export, negative merge evidence, reviewer identity/timestamp and exact tested commit in the issue traceability record.

Until an authorized owner completes this checklist, GOV-002 is **BLOCKED — OWNER ACTION REQUIRED**.

Hosted repeatability evidence: implementation candidate `c53146f172293461a1e229b78d8945d2cd70b6cf` passed every independent gate, production HTTPS browser acceptance and `Required checks` twice consecutively in runs [46980727006](https://github.com/qountau/new-school-management-saas-development/actions/runs/46980727006) and [46981229680](https://github.com/qountau/new-school-management-saas-development/actions/runs/46981229680). This closes CI-001 and STAFF-E2E-001 repository execution evidence but does not close QA-002, GOV-001 or owner-controlled provider gates.

## Current remediation gates

- [x] Preserve all 55 audited-master migrations unchanged; add only forward migration `20261203000012_support_reply_identity_policy.sql` (56 total) and preserve all prior security/financial controls.
- [x] Use genuine HTTPS browser transport with matching Better Auth origin and Secure cookies.
- [x] Keep production HTTPS validation unchanged.
- [x] Replace hydration-dependent staff review clicks with native server-action forms.
- [x] Assert persisted staff request, membership, role, reason and audit state.
- [x] Retain independent CI gates and fail-closed aggregate; add workflow regression tests.
- [ ] Complete every QA-002 module workflow in Chromium.
- [ ] Obtain two consecutive successful hosted runs on one exact final commit.
- [ ] Obtain independent review.
- [ ] Owner: prove branch protection/required review/required check settings.
- [ ] Owner: execute approved Neon, Vercel, SMTP, R2, AzamPay, Beem and scheduled-worker acceptance.
- [ ] Do not merge or deploy without explicit approval.

Classification: **NOT READY**.

Current classification: **NOT READY**. Repository QA-002 completion and every unchecked owner item are release gates, not optional follow-up.

## Repository and change approval

- [x] PR #7 merged as `a19b2b769dafcedbd873537b155366e372a0fef2`; baseline refreshed.
- [ ] Complete the remaining QA-002 browser workflow matrix and obtain exact-head hosted CI evidence.
- [ ] Review the new post-PR remediation pull request independently; verify its head and all required checks.
- [ ] Confirm the approved diff preserves 55 ordered canonical migrations and does not edit migration history.
- [ ] Confirm rollback/runbook ownership and maintenance window.
- [ ] Merge only through protected `master`; do not bypass required checks or approval.

## Neon and authorization

- [ ] Capture approved Production project/branch/endpoint/database fingerprint without exposing credentials.
- [ ] Create/verify distinct restricted migration, application and Better Auth identities.
- [ ] Take and test an appropriate backup/restore point.
- [ ] Apply migration 55 through the approved migration identity and run auth preflight/health.
- [ ] Verify effective grants, RLS, function ownership/search paths and tenant-negative probes.
- [ ] Confirm staff requests use canonical memberships/roles and guardian claims remain student-specific.

## Vercel and runtime

- [ ] Verify project/team, exact commit, variable names/scopes, Node 22, region and deployment protection.
- [ ] Validate alias/TLS, sanitized health, logs and rollback from the deployed exact commit.
- [ ] Confirm `/debug` is absent and unauthorized staff-request access is denied.

## External providers

- [ ] SMTP: SPF/DKIM/DMARC plus real verification/recovery/activation delivery.
- [ ] R2: private bucket, scoped token, exact-origin CORS, integrity rejection, tenant isolation, deletion retry and dry run.
- [ ] AzamPay: approved sandbox checkout/status/reconciliation with exact currency, amount and provider identifier.
- [ ] Beem: approved sandbox delivery, retries, quota and safe failure behavior.
- [ ] Record evidence without storing secrets or personal data in the repository.

## Scheduled operations

- [ ] Configure matching cron/reconciliation secrets in approved scopes.
- [ ] Observe repeated successful runs, bounded batches, lease contention and idempotency.
- [ ] Prove timeout, failed-run, missing-run and alert response procedures.

## Role-aware acceptance

- [ ] Owner: provisioning, settings, membership, audit and anti-last-owner behavior.
- [ ] Administrator/headmaster: allowed administration and forbidden privilege escalation.
- [ ] Teacher: assigned academics, attendance and marks; finance/member denial.
- [ ] Accountant: fees/payments/expenses/reports; document/refund denial where ungranted.
- [ ] Receptionist: admissions/guardian operations; privileged administration denial.
- [ ] Guardian: expiring single-use invitation, own-child visibility, replay/revocation/wrong-account/cross-tenant denial.
- [ ] Confirm persistence after reload and audit records for high-impact operations.

## Governance and release decision

- [ ] Require the exact CI check and independent approval on protected `master`.
- [ ] Block direct/force pushes and branch deletion except documented emergency actors.
- [ ] Attach owner evidence to the release record and obtain accountable sign-off.
- [ ] Reclassify only from evidence; do not treat a build, double, CI pass or deployment status as provider/Production acceptance.
