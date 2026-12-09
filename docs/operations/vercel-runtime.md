# Vercel runtime acceptance

Repository configuration is necessary but is not evidence that the Production alias, environment scopes, protection or runtime are correct.

## Repository contract

- Node.js `22.x` is pinned in `package.json` and CI.
- Every route in `vercel.json` uses the Node runtime, is force-dynamic, has a 60-second maximum duration and requires `CRON_SECRET` bearer authentication.
- Vercel reconciliation is a daily fallback. The five-minute GitHub scheduler is the operational payment schedule.
- Migrations never run at application startup. `DATABASE_URL_UNPOOLED` belongs only in an approved migration environment/job.

## Owner acceptance procedure

Perform this first in Preview, then Production only under explicit change approval.

1. Confirm project/team, Git integration, framework, root directory, install/build commands and Node 22 runtime. Record settings without secret values.
2. Inventory every variable from `.env.example` by name and scope. Keep Preview and Production values separate. Verify runtime database URLs use distinct restricted logins; do not expose or add the owner migration URL to the application runtime.
3. Confirm the intended Production alias/domain and TLS. Review Deployment Protection deliberately: acceptance must test the same public/protected access mode intended for users and schedulers.
4. Deploy the exact approved commit. Record commit SHA, deployment ID, alias and timestamps.
5. Fetch `/api/health` through the intended alias. Retain only sanitized status/codes. It must not redirect to an unexpected deployment, leak details or return a cached result. `npm run check:deploy -- --url <alias>` performs this step and fails the run on a platform 404, a protection wall, a cacheable answer or any unhealthy check; it is read-only and safe to run against Production. The deployment URL working while the alias fails is a domain-binding fault, not an application fault — see `docs/operations/DEPLOYMENT-TROUBLESHOOTING.md`.
6. Inspect runtime/build logs for startup/configuration/database/auth errors without copying secrets or provider payloads.
7. Exercise authenticated login/session and one authorized feature journey. Verify unauthenticated and cross-tenant negatives.
8. Invoke each cron only in the approved environment with the matching secret. Confirm 401 for a wrong bearer, bounded completion, idempotent rerun and sanitized failure behavior. Do not invoke provider-affecting Production jobs without separate approval.
9. Confirm rollback points to a known-good deployment and document who can deploy, promote, change variables and read logs.

A successful Vercel commit status or local build alone does not satisfy this procedure.

When the site does not answer, `docs/operations/DEPLOYMENT-TROUBLESHOOTING.md` separates the three
layers (edge alias, build output, application) before any code is read.
