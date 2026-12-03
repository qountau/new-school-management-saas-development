# ShuleDesk remediation baseline — 3 December 2026

## Current source of truth — post-PR #15

- Live audited `master`: `1691ebd494fe693115baa0613a2df9d2c4757861`; tree `d41fc96af20b3d06f19c601a6a567ca241b34052`.
- PR #15 candidate `e6263f3c2924bebcc5182918c2f03cc66379b5d1` passed all six mandatory jobs twice in runs `47063561435` and `47064001648`, including 20/20 production-built HTTPS Chromium acceptance.
- PR #15 merged without a recorded formal review despite its explicit NOT READY / DO NOT MERGE warning. Post-merge master run `47065029004` passed all six mandatory jobs.
- Live-master migration inventory: 58 immutable files. This payment validation and E2E remediation adds no schema migration and leaves all 58 unchanged.
- TT-001, TERM-001 and DB-TEST-001 remain implemented on master. Current work addresses fail-closed AzamPay expiry/environment/schema/reference validation and adds visible payment/fee/guardian lifecycle acceptance.
- QA-002, governance, independent review and owner-controlled provider/Production evidence remain open.
- Release decision: **NOT READY FOR PRODUCTION**.

## Historical PR #12 / PR #13-candidate chronology

- Audited `master`: `4c969a687fc2c23f0d9f26091f2b009a8a15f745`, merge commit for PR #12.
- PR #12 head: `acba472319aad06945c14cd77fd98645e482b3c8`; merged at `2026-12-03T06:32:46Z`; formal review submissions: none.
- PR #12 exact-head successes: runs `47049939005` and `47050250674`, including 20/20 production-built HTTPS Chromium tests and successful `Required checks`.
- Post-merge master run `47050860663`: Quality, Database/identity, Security/policy and Production build passed; Production browser acceptance failed 1/20 and `Required checks` failed.
- Retained trace diagnosis: the file-delete server-action POST was aborted by the test's immediate reload. The correction must await dialog success and durable `deleted` state before navigation.
- Baseline migration inventory: 55 immutable SQL files; aggregate content checksum `bdd218687ff9bf063fd764561eaa5541b60c649c32bfb5613305d2853e443425`.
- Remediation migration: `20261203000012_support_reply_identity_policy.sql` binds `author_user_id` to `auth.uid()` and reserves `from_platform=true` for platform administrators. Historical migration `20260101000014_supporting_systems.sql` remains unchanged. Branch inventory is 56; aggregate sorted content checksum is `2c89ad0eeac9c6514f12c9af9250bc7dd5387f1e0cb540626132de507a5acc4d`.
- Governance evidence remains inconclusive: rulesets API returned `[]`; classic protection returned HTTP 403. PR #12 merged despite its NOT READY warning and without a formal independent review. GOV-002 is `BLOCKED — OWNER ACTION REQUIRED`.
- Remediation implementation head `56e66df7d1b450ecfcb47d4d90f2f930fc7d1104` passed every mandatory hosted job, including 20/20 production-built HTTPS Chromium tests and `Required checks`, in runs `47053198579` and `47053201389`.
- Release decision: **NOT READY FOR PRODUCTION**. QA-002, governance, independent review and all owner-controlled provider/Production gates remain open.

## Initial changed-file plan

1. `tests/e2e/payments-storage.spec.ts` — await the real delete action completion and durable state before reload.
2. `db/migrations/20261203000012_support_reply_identity_policy.sql` — additive RLS identity/provenance hardening.
3. `tests/db/support-replies.test.mjs` — spoofed-author, forged-platform, platform-success and tenant negatives.
4. Active remediation reports, QA-002 plan and `README.md` — reconcile PR #12 candidate success, merged-master failure and current statuses without erasing history.
5. Focused and full disposable verification, followed by an unmerged PR and exact-head hosted evidence.
