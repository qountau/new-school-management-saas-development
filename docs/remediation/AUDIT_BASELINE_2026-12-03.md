# 3 December 2026 remediation baseline

- Audited and current `master`: `908720132bf1aa4f1988140ae0768cc69735a5e1` (merge commit for PR #11).
- PR #11 head: `de01ea1b5a3057c4613cf54a4a23f80ad26194f1`; merged at `2026-12-03T05:11:04Z` with no formal reviews recorded.
- PR workflow `47040334009`: Production browser acceptance and Required checks failed before merge.
- Post-merge master workflow `47040708580`: 17/20 Chromium tests passed; Production browser acceptance and Required checks failed.
- Reproduced failure roots from hosted annotations and inspected source:
  - `src/app/(app)/support/actions.ts`: `ticket_replies` INSERT named four columns but supplied three expressions/parameters.
  - `tests/e2e/payments-storage.spec.ts`: `/file/i` ambiguously matched document type and file controls instead of stable `#up-file`.
  - `tests/e2e/payments-storage.spec.ts`: stale-token assertion queried nonexistent `public.payments.gateway_reference`; canonical school-payment order evidence is in `public.gateway_orders`.
- Migration inventory at baseline: 55 immutable migration files. No applied migration is changed by these three fixes.
- Governance evidence available to this integration: repository rulesets API returned `[]`; classic `master` branch-protection API returned HTTP 403 (`Resource not accessible by integration`). This is inconclusive. GOV-002 is `BLOCKED — OWNER ACTION REQUIRED` pending authorized owner evidence and configuration.
- Release decision: **NOT READY**. Production/provider acceptance remains owner-controlled; no deployment or provider mutation is authorized.
