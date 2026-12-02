> **Start here:** [docs/FRESH-START.md](docs/FRESH-START.md) (first run) · [docs/STATUS.md](docs/STATUS.md) (what is built, tested, verified, deployed)
> · [docs/SECURITY-ROLLOUT.md](docs/SECURITY-ROLLOUT.md) · [docs/PRODUCT-IDEAS.md](docs/PRODUCT-IDEAS.md)
> Older planning documents in `docs/` are historical; STATUS.md is the single source of truth.

# ShuleDesk — multi-tenant school management for Tanzania

Next.js (App Router) · TypeScript · Tailwind · PostgreSQL with Row Level Security · SQL migrations as the schema of record (`supabase/migrations`).

**Read first:** `docs/02-handover-and-merge.md` (what is real, what is not, how to merge) and `docs/01-analysis-and-architecture.md`.

## Commands
```bash
npm install
node scripts/migrate.mjs                    # sandbox: apply supabase/migrations to DATABASE_URL
node --test tests/db/security.test.mjs      # database security + finance integrity tests (rolled back, leaves no data)
node --test tests/unit/lib.test.mjs         # unit tests
npm run build && npm run start
node scripts/make-icons.mjs                 # regenerate PWA icons (sharp is in devDependencies)
node scripts/create-platform-admin.mjs you@example.com "note"
```
Environment variables: see `.env.example`.

## Layout
`supabase/migrations` schema + RLS (source of truth) · `supabase/local` sandbox-only Supabase shim · `supabase/storage` storage policies (unverified) · `src/dal` data access layer · `src/lib` auth adapter, context, i18n, validation, formatting · `src/components` design system · `src/app` routes · `tests` · `docs`.

## Status — all 12 batches implemented
Batches 1–8 (platform, onboarding, academics, students, attendance, finance, staff, reports) as before, plus:

- **Batch 9 — Examinations** (`20260101000011`): exams + `exam_results`, insert-only marks with superseded corrections, `enter_exam_marks()` (validates subject ∈ student's class), state machine draft → pending → approved → published, `report_card()` JSON with per-subject ranks. Pages: `/exams`, `/exams/entry`, `/exams/[id]`; student profile results tab.
- **Batch 10 — Communication** (`20260101000012`): announcements (draft/published, audience-scoped, fan-out notifications), `message_outbox` (provider-agnostic: queued → sent/failed only by a delivery worker), `send_message()` to all guardians of a student, per-user `notifications`. Pages: `/announcements`, `/messages`, `/notifications` + bell in the shell.
- **Batch 11 — Subscriptions** (`20260101000013`): `subscription_plans` (trial/standard/growth), per-school subscription, server-enforced limits via triggers (`assert_student_limit`, `assert_staff_limit`, `assert_sms_limit` — blocking, not advisory), `platform_set_school_plan()` audited. Pages: `/subscription` (school), `/platform/plans` (platform admin).
- **Batch 12 — Supporting systems** (`20260101000014`): timetable (unique class/stream/day/period slots, weekly grid UI), `uploaded_files` (sandbox local storage under `uploads/<school>/` with SHA-256, MIME allow-list, 10 MB cap; same table becomes Storage metadata on Supabase), support tickets + replies (school ↔ platform), `system_settings`, append-only `platform_audit_logs`. Pages: `/timetable`, `/files`, `/support`(+`/[id]`), `/platform/support`(+`/[id]`).

**Defect fixes over the original handover:** PWA icons are generated and committed in `public/icons/`. Production authentication now uses Supabase Auth through `@supabase/ssr` (verified server sessions, PKCE callback, email verification/recovery, global sign-out after password changes); the scrypt adapter is retained only for disposable local tests and is refused in Production. Login throttling is database-backed and shared across instances.

Auth is still the sandbox adapter pending Supabase Auth (swap contract in docs/02). Not production-ready: Supabase Auth swap, Storage verification on a real project, deployment/monitoring, browser-level UI tests, and a formal accessibility audit remain.
