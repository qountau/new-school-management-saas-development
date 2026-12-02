# 04 — Batches 9–12 completion notes

> **Historical document — superseded.** The current runtime is Neon PostgreSQL, self-managed Better Auth, Kysely/SQL and private Cloudflare R2. Do not follow Supabase, Drizzle push, or removed bootstrap instructions here. Use `README.md` and `docs/remediation/ENGINEERING_REMEDIATION_REPORT_NEON_BETTER_AUTH_R2_2026-12-02.md`.

This file records how Batches 9–12 were completed on top of the Batches 1–8 codebase, following the original architecture (SQL migrations as the source of record, SECURITY DEFINER RPCs for every state change, RLS on every table, permission checks in both the DAL and the database).

## Migrations
| File | Batch | Contents |
|---|---|---|
| `20260101000011_examinations.sql` | 9 | `exams`, `exam_results` (insert-only marks; corrections supersede via `is_current`), `enter_exam_marks()`, `set_exam_status()` (draft→pending→approved→published, one permission per step), `report_card()` (per-subject and class rank over published marks only), `is_teacher()` |
| `20260101000012_communication.sql` | 10 | `announcements`, `message_outbox`, `notifications`, `messages.send` permission, `notify_announcement()` fan-out, `send_message()` (queues one row per guardian; SMS cap enforced by trigger) |
| `20260101000013_subscriptions.sql` | 11 | `subscription_plans` (trial/standard/growth seeded), `school_subscriptions`, `my_plan()`, `usage_counts()`, `assert_*_limit()` + BEFORE INSERT triggers (server-enforced, not advisory), `platform_set_school_plan()` (audited) |
| `20260101000014_supporting_systems.sql` | 12 | `timetable_slots` (unique class/stream/day/period), `uploaded_files` (sha256, MIME allow-list, 10 MB, tenant-prefixed path), `support_tickets` + `ticket_replies` (sequential numbers like admissions), `system_settings`, `platform_audit_logs` (append-only, platform-admin readable) |

## Defect fixes (from the handover audit)
1. **PWA icons** — generated with `scripts/make-icons.mjs` and committed in `public/icons/`; `sharp` added to devDependencies. The service worker precache now resolves on a fresh clone.
2. **Auth adapter** — kept as the swap-in contract (production = Supabase Auth), but hardened: password reset with hashed single-use 60-minute tokens, database-backed login throttle (`auth.login_attempts`, shared by all instances), and `session_version` in the session cookie so a password reset invalidates every existing cookie.

## Deliberate scope decisions
- No SMS/SMTP vendor integration: `message_outbox` records what must be delivered; a worker moves status to sent/failed. Nothing is faked.
- Files are stored on local disk under `uploads/<school_id>/` in the sandbox. On Supabase the same `uploaded_files` table becomes the metadata source and bytes move to the private `school-documents` bucket (policies already shipped in `supabase/storage/policies.sql`).
- Plan limits block at the database level; lowering a plan never deletes existing records.
- Examinations keep the attendance/finance integrity model: marks are insert-only, corrections supersede, and only published results are visible to parents/students.

## Remaining before production
Supabase Auth swap (docs/02 contract unchanged), run `tests/db` against a real Supabase project, verify Storage policies, deployment/monitoring/backups, browser-level UI tests, accessibility audit.
