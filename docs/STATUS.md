# ShuleDesk: single source of truth for project status
Last verified: 29 Nov 2026. Levels: **Built**, **Tested locally** (plain PostgreSQL 16 + production build), **Verified on Neon**, **In production**.

| Area | Built | Tested locally | Verified on Neon | Notes |
|---|:-:|:-:|:-:|---|
| Platform console (overview, schools, school detail, audit) | yes | yes | no | 30-step end-to-end run incl. real form posts |
| Platform-owned onboarding (owner account + school + trial) | yes | yes | no | self-service signup closed by default |
| Subscription lifecycle (trial/grace/past due) + owner banner | yes | yes | no | informational; nothing is auto-suspended |
| Plan-fee billing by platform owner | yes | yes | no | manual, referenced, audited |
| Automatic invoicing by class fee structure | yes | yes | no | on enrolment, per term, daily cron |
| Payment reference rules + second-person verification | yes | yes | no | bank/mobile/cheque references validated, unique |
| Online payments (AzamPay) | partly | yes | no | hidden behind `ONLINE_PAYMENTS_ENABLED` + `ONLINE_PAYMENTS_PILOT_SCHOOL`; DB contract (gate, balance check, idempotent settle, secret-column constraints) is tested; Selcom fully removed; needs AzamPay sandbox verification before enabling |
| RLS enforced for the app | yes | yes | no | `npm run audit:rls` reports zero application writes that bypass RLS; set `DB_APP_ROLE=authenticated` everywhere the migrations are applied |
| File storage (Cloudflare R2, private bucket, signed direct upload, authorised download) | yes | yes (local S3-compatible server) | no | run `npm run r2:selftest` with your credentials; see R2-SETUP.md |
| CI (typecheck, lint, tests, build, RLS gate, secret scan) | yes | n/a | n/a | `.github/workflows/ci.yml` |

Tests: 80 database tests, 9 unit tests, typecheck clean, lint 0 errors (1 pre-existing warning), production build OK.

## Not done yet (in priority order)
1. Rotate the credentials that were committed (you).
2. Switch on `DB_APP_ROLE` (SECURITY-ROLLOUT.md).
3. ~~Guardian invitation flow~~ Done (single-use 72h tokens, hash at rest, revocable link, staff verification, DB tests).
4. File storage is built (R2); it still needs your bucket, token and CORS rule, then `npm run r2:selftest`.
5. Email delivery and notification/fee-reminder templates. SMS outbox worker and SMS delivery of one-time owner setup links are built and DB-tested (docs/SMS-DELIVERY.md); Feishu-style email is still missing.
6. MFA and re-authentication for platform administrators.
7. Nonce-based CSP, error monitoring (e.g. Sentry), uptime check, tested backup restore, incident runbook.
8. Browser-level tests (Playwright) and an accessibility pass.
9. ~~Encrypt payment-gateway secrets at rest~~ Done (`enc:v1:` AES-256-GCM, `npm run secrets:reencrypt`).

The older documents `01-analysis*.md` and `02-handover-and-merge.md` describe the original plan and are historical.
