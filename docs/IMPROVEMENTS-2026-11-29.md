# Improvements shipped 2026-11-29

This pass closes the risky/incomplete parts of the ShuleDesk app code. Nothing here enables a gateway or SMS
provider by itself: production still requires the environment variables below to be set, and an AzamPay sandbox to
verify an end-to-end payment before `ONLINE_PAYMENTS_ENABLED=on`.

> **Provider note (updated):** these notes were written while the gateway was Selcom. Selcom was replaced by
> AzamPay in `20261130000001_azampay_provider_switch.sql` and the retired identity was removed in
> `20261203000060_retire_selcom_provider.sql`. Read every provider reference below as AzamPay.

## 1. Tenant isolation is actually enforced now
- `withUser()` drops to `DB_APP_ROLE` (`authenticated`) so PostgreSQL applies RLS to the app itself.
- `npm run audit:rls` used to list **14 application writes** that only worked because the owner bypassed RLS. It now reports **zero**.
- New SECURITY DEFINER functions replace raw table writes: school profile/settings/campuses, student/guardian updates,
  member removal/role changes with last-owner protection, expense void with reason + audit, and the online order path.
- Guardian invitations are single-use, tied to one student relationship, verified by staff, revocable (`student_guardians.active=false`),
  and stored only as token hashes. The old `link_portal_account()` email-linking path is gone.
- Database tests cover all of the above (`tests/db/rls-hardening.test.mjs`).

## 2. Online payments are a real, gated implementation (still off by default)
- The mock `ORD-` order flow is gone. Real flow: `create_gateway_order()` → AzamPay create-order → optional USSD push →
  `sync_gateway_order()` → idempotent `record_payment()`. Webhook never trusts the callback: order is re-checked
  with the provider, the amount must match, settlement is idempotent, and `sync_gateway_order()` re-verifies amount vs the order.
- Double safety gate: `ONLINE_PAYMENTS_ENABLED=on` **and** `ONLINE_PAYMENTS_PILOT_SCHOOL` (comma-separated ids/slugs).
  `create_gateway_order()` also refuses to mint orders while the platform flag is off (defence in depth).
- Gateway credentials are AES-256-GCM encrypted at rest (`enc:v1:` format, `PAYMENT_SECRET_KEY`).
  `payment_gateways` is readable only by `settings.manage`; encrypted columns widened to 500 chars; the app encrypts on save,
  decrypts only for gateway calls. `npm run secrets:reencrypt` migrates legacy plaintext rows (dry-run by default).
- `sync_gateway_order()` falls back to another active member holding `finance.record_payment` (owners preferred) if the
  initiator's membership was removed between order and settlement.
- DB tests: `tests/db/online-payments.test.mjs` (gate, balance check, amount mismatch, duplicate webhook idempotency,
  credential visibility, settlement fallback).

## 3. The SMS outbox now delivers
- New dispatcher: `/api/cron/sms` (every 5 minutes in `vercel.json`) claims `message_outbox` rows atomically,
  sends via Beem (`https://apisms.beem.africa/v1/send`), reports sent/failed per message, recovers stale claims after 30 minutes,
  and caps attempts at 3. It answers 503 unless `SMS_DISPATCH_ENABLED=on` and Beem credentials are set.
- Monthly plan SMS quota counts queued/processing/sent rows (`usage_counts()` updated).
- Seeded headmaster/school_admin/academic_officer roles now actually hold `messages.send` (the Messages UI was unusable otherwise).
- One-time owner setup links are sent by SMS when the owner profile has a phone and Beem is configured; the link is
  still shown once in the platform console for manual hand-off. Details: `docs/SMS-DELIVERY.md`.
- DB tests: `tests/db/sms-dispatch.test.mjs`.

## 4. Tooling that now passes
- `npm run typecheck` — clean
- `npm run lint` — 0 errors (1 pre-existing warning in `app-shell.tsx`)
- `npm test` — 9/9 (test runner now uses `tsx`; unit tests import TypeScript sources)
- `npm run test:db` — 80/80 (production build `npm run build` also passes)
- `npm run audit:rls` — zero ungranted write paths

## 5. Required production steps (in order)
1. Back up the database; apply migrations (`npm run migrate`). 27 migration files total.
2. Neon: `GRANT authenticated TO <your_app_db_user>;` then set `DB_APP_ROLE=authenticated` everywhere the app runs.
3. Rotate any credentials that were ever committed.
4. Set `PAYMENT_SECRET_KEY` (`openssl rand -base64 32`). If payment_gateways has legacy plaintext rows, run (on staging first):
   `npm run secrets:reencrypt` then `npm run secrets:reencrypt -- --apply`.
5. Enable SMS: set `SMS_DISPATCH_ENABLED=on`, `BEEM_API_KEY`, `BEEM_SECRET_KEY`, `BEEM_SENDER_ID`, and `CRON_SECRET`; deploy.
6. Enable online payments only after the AzamPay sandbox verifies create → USSD/checkout → webhook → payment row:
   set `ONLINE_PAYMENTS_ENABLED=on`, set `ONLINE_PAYMENTS_PILOT_SCHOOL=<pilot id or slug>`, run one real transaction,
   then widen the pilot gradually.
7. Verify `/api/cron/sms` returns 200 (or 503 until enabled) and `/api/health`.

## Files to read first
`docs/SECURITY-ROLLOUT.md`, `docs/SMS-DELIVERY.md`, `docs/STATUS.md`, `db/migrations/20261129000001..000007`,
`src/lib/payments/secret-box.ts`, `src/lib/sms/*`, `tests/db/*`.
