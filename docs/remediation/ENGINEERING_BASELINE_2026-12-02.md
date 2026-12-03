> **Current audit status — post-PR #15, 3 December 2026**
>
> Current audited `master` is `1691ebd494fe693115baa0613a2df9d2c4757861` (tree `d41fc96af20b3d06f19c601a6a567ca241b34052`), merge commit for PR #15. Candidate `e6263f3c2924bebcc5182918c2f03cc66379b5d1` passed all six mandatory jobs twice in runs `47063561435` and `47064001648`; post-merge master run `47065029004` passed all six jobs. PR #15 merged without a formal review despite its NOT READY / DO NOT MERGE warning. Historical PR #11–#14 evidence below remains chronology. Live master has 58 immutable migrations; this payment/E2E remediation adds no schema migration. QA-002, GOV-001/GOV-002, independent review and owner-controlled provider/Production gates remain open. Decision: **NOT READY FOR PRODUCTION**.

# ShuleDesk refreshed engineering baseline — 2026-12-02

Hosted repeatability evidence: implementation candidate `c53146f172293461a1e229b78d8945d2cd70b6cf` passed every independent gate, production HTTPS browser acceptance and `Required checks` twice consecutively in runs [46980727006](https://github.com/qountau/new-school-management-saas-development/actions/runs/46980727006) and [46981229680](https://github.com/qountau/new-school-management-saas-development/actions/runs/46981229680). This closes CI-001 and STAFF-E2E-001 repository execution evidence but does not close QA-002, GOV-001 or owner-controlled provider gates.

## Current-master remediation snapshot

- Starting master: `2c738e5945bf0e5c49a1d1623f760eb1969dd67b` (externally merged PR #9). Current code candidate: `c53146f172293461a1e229b78d8945d2cd70b6cf`; documentation is being refreshed afterward and exact final CI evidence is still pending.
- PR #8 (`e850cdb`) and PR #9 (`2c738e5`) were merged despite failed/insufficient exact-head evidence; neither merge is treated as release approval.
- Audited master contained 55 immutable forward migrations. This remediation adds only `20261203000012_support_reply_identity_policy.sql`, bringing the branch to 56; no historical migration was edited. Disposable PostgreSQL fresh migration applied 56/56.
- Root findings: CI-001 was a production HTTP/secure-cookie origin mismatch; STAFF-E2E-001 was a pre-hydration client-only click with no default form submission; QA-002 remains incomplete; GOV-001 remains owner-controlled.
- Current classification: **NOT READY**.

## Exact source baseline

- Default branch refresh: `master` at `a19b2b769dafcedbd873537b155366e372a0fef2`.
- Latest merged remediation: PR #7, merged 2026-12-02 as `a19b2b769dafcedbd873537b155366e372a0fef2` from head `63cfdd933be8c70be183be6eba3406e4b3fa0d87`.
- Active Arena branch was clean at `63cfdd9`, then fast-forwarded to exact `origin/master` and pushed before post-PR work. Arena fixes remain on that fixed branch name as required by the execution environment.
- Successful PR-head CI: `46948404020`. Latest master push CI at refresh: `46949054276` was in progress; it is not represented as successful evidence until completion.
- Earlier failed PR #7 development runs `46942224497` and `46942767916` exposed E2E fixture defects; those defects were corrected before successful PR and master runs.
- PRs #1–#7 were reviewed through current source/history; reports are not accepted in place of executable evidence.

## Canonical migrations

- `db/migrations` contains **55** ordered forward SQL migrations, ending at `20261202000011_staff_onboarding_canonical.sql`.
- SHA-256 digest of the sorted per-file checksum manifest: `bdd218687ff9bf063fd764561eaa5541b60c649c32bfb5613305d2853e443425`.
- First migration checksum: `d58d58c07f28002c556dfb98b97029be36900b780ca8da39905d9e9b79d9fbf7`.
- Latest migration checksum: `db934ce0877c1231ce6e57abe4dd33eecfebad566878f9d5b26082d50f97a41a`.
- Current fresh PostgreSQL verification applies 56/56; supported upgrade verification must pass 39 prerequisite/base + 17 upgrade with an idempotent rerun.
- `db/migrations` remains the sole schema source. No runtime/startup migrations or Supabase/Drizzle schema source exists.

## Architecture and configured gates

- Node 22, Next.js 16.4.6, React 19.2.6, Better Auth 1.7.29, Neon/PostgreSQL, SQL/Kysely DAL, private R2, AzamPay, Beem, SMTP, Vercel and GitHub Actions remain unchanged.
- CI runs locked install, typecheck, lint, unit, fresh migration, auth preflight, upgrade/rerun, DB, auth, storage, Chromium, RLS/static SQL, history-secret, dependency and production-build gates.
- At post-PR implementation start, local full results from exact source were unit 200/200, DB 181/181, auth 10/10, storage 9/9 and Chromium 3/3 in hosted CI.

## Post-PR #7 reproduced defects

1. **NAV-001:** Staff Requests navigation declared removed key `users.manage`; route/actions/SQL correctly used `members.manage`.
2. **STAFF-UI-001:** rejection UI said optional and had no client limits; action passed untrimmed/unvalidated input despite SQL requiring 3–300 characters.
3. **SUB-UI-001:** every active member saw platform checkout UI although API/SQL require `settings.manage` or platform administration.
4. **DOC-003:** baseline, architecture and release documents still described PR #7 in its pre-merge state or cited pre-PR SHAs, 53/54 migrations and obsolete test totals.
5. **QA-002 residual:** three Chromium journeys were useful smoke tests but not role-aware acceptance. Post-PR work adds deterministic school-admin, headmaster, teacher, accountant, receptionist and guardian fixtures plus staff navigation/review, subscription visibility and direct checkout API negatives. Provider-backed and full Production role acceptance remains owner-controlled.

## Safety boundary and external blockers

No Production database, credentials, data, payment, message, object, deployment or governance setting was changed. Neon target/backup/migrations, Vercel exact deployment, real SMTP/Beem, private R2, AzamPay sandbox, schedules/alerts and protected-master evidence remain `BLOCKED — OWNER ACTION REQUIRED` until directly demonstrated.
