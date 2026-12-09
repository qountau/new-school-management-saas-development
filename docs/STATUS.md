# ShuleDesk current status

**V1 launched / closed 2026-12-08** — `master` @ `0fa953d` (PR #68), all six CI jobs green. The
audit programme is complete; see `docs/audit-loop/V1-CONSOLIDATED-LEDGER.md` §8 and, for
per-school setup, `docs/operations/ONBOARDING_CHECKLIST.md`.

Last repository verification: 2026-12-02. Runtime architecture: Next.js 16, Node.js 22, Neon PostgreSQL, self-managed Better Auth, Kysely/SQL, private Cloudflare R2, Vercel and GitHub Actions. `db/migrations` is the only schema source.

| Area | Code/local status | Production status |
|---|---|---|
| Tenant application and platform console | Built and covered by DB/RLS tests | Owner verification required |
| Better Auth (`better_auth` schema and dedicated pool) | Built; read-only preflight and health readiness checks included | Neon target, role login/grants and migration application must be confirmed |
| Email verification/recovery/owner activation | Built; no administrator-visible secret links | SMTP/domain and delivery not live-verified |
| TOTP and fresh reauthentication | Persistent replay guard and POST reauthentication built/tested | Browser authenticator flow not live-verified |
| School/platform payment review | Separate, permission-controlled, audited workflows built/tested | Production data migration and provider evidence not confirmed |
| R2 uploads/deletions/cleanup | Reservations, quota, retry lifecycle and strict read-only dry-run built/tested | Non-Production R2 verification required |
| Payment reconciliation | Five-minute GitHub workflow plus daily Vercel fallback preserved | Workflow secrets/run history require owner verification |
| CI/security gates | Typecheck, lint, unit, DB, storage, migrations, RLS, secret scan, audit and build configured | GitHub check must pass for each PR |

Historical Supabase, Drizzle and local-bootstrap documents are retired and non-operational. See `README.md`, `docs/FRESH-START.md`, `docs/NEON-BETTER-AUTH-OPERATIONS.md`, and the latest report under `docs/remediation/`.

Release remains **READY AFTER LISTED OWNER ACTIONS**, not Production-verified. Required owner actions include Preview migration/preflight, Neon role verification, SMTP/R2/provider sandbox checks, browser auth/accessibility checks, Vercel Production access review, backup restore evidence and successful required GitHub checks.
