# Deployment troubleshooting

What to do when the deployed site does not answer, and how to tell *which* of three independent
failures you are looking at. Written after a Production deployment sat behind a domain that served
`404 DEPLOYMENT_NOT_FOUND`, while the deployment itself was `READY`.

## First move: the two-URL test

Compare **the deployment's own URL** with **the domain**:

| where to find it | looks like |
| --- | --- |
| Vercel → Deployments → the deployment → `⋯` → Visit | `project-<hash>-<team>.vercel.app` |
| the address users type | `project.vercel.app` or a custom domain |

| unique deployment URL | domain | conclusion |
| --- | --- | --- |
| works | **404** | The **alias** is wrong. The deployment is fine. Go to §1. |
| **404** | 404 | The deployment is not served at the edge at all. Go to §1, then escalate. |
| works | works, but shows an error page | The application is failing. Go to §2. |

One request answers it. `curl -sI <url>/api/health` is enough: a `404` from Vercel is the platform,
anything else came from the application.

## The three layers

```
  browser
     │
  ①  edge router        hostname → deployment        ✗ 404 DEPLOYMENT_NOT_FOUND
     │                                                ✗ NOT_FOUND
  ②  build output       routes baked at build time    ✗ a static 404, a redirect
     │
  ③  the Next.js app    your code                     ✗ 500, ERROR <digits>
```

Each layer has its own signature. `DEPLOYMENT_NOT_FOUND` cannot be a bug in the application: the
request never reached it. Do not start reading code for a layer-① failure.

## §1 The domain does not point at the deployment

A deployment carrying the `Production` target is a **label**. The domain is a **separate pointer** at
it, and the two can drift. That separation is deliberate — it is what gives you preview URLs per
commit, branch domains and instant rollback — and it is why promoting a deployment never moves the
domain.

Check, in this order:

1. **Vercel → Settings → Domains → Edit.** If a **git branch** is filled in, the domain follows that
   branch's latest deployment. When that deployment is a *Preview*, the production hostname can have
   nothing live behind it. **Clear the branch** so the domain follows Production.
2. **Is another project claiming the same hostname?** Use the project switcher. Two projects with
   similar names, both claiming the domain, produces exactly this 404.
3. From a machine with the CLI:
   ```
   npx vercel alias ls
   npx vercel inspect <domain>
   ```
4. Redeploy after changing either, and re-run the two-URL test.

Deploying many commits in a day makes this drift more likely, not less: every promotion is another
chance for the pointer to lag.

## §2 The application cannot boot

Symptom: an HTML 500 that names nothing — Vercel's "A server error occurred. Reload to try again."
with an `ERROR <digits>` digest. That digest is opaque on purpose; it exists to be matched against the
logs.

**Open `/api/health` first.** It is excluded from the configuration gate and answers JSON even when
the application cannot boot. It names the failing piece:

| `checks` entry | meaning |
| --- | --- |
| `runtime_configuration: required_configuration_missing` | a required variable is absent |
| `application_database: missing` | `DATABASE_URL` is not set |
| `application_database: connection_failed` | set but unreachable (pooled/direct mix-up, IP allowlist, wrong password) |
| `authentication_database: missing_tables` | the `better_auth` schema was never migrated — migrations do **not** run at startup |
| `database_target: different_database` | `DATABASE_URL` and `AUTH_DATABASE_URL` point at different databases |
| `database_target: expected_mismatch` | `DATABASE_TARGET_FINGERPRINT` does not match the database |
| `mail: missing_configuration` | no SMTP; mail makes the deployment report `503 unhealthy` by design |

If `/api/health` itself is a 500, the page named the variables instead: open the site root. Since
`src/proxy.ts` was added, an unconfigured deployment shows **"This deployment is not configured
yet"** with the exact variable names and remedies.

### What production requires

All of these, and each one throws at boot if wrong:

```
DATABASE_URL                       pooled application connection string
AUTH_DATABASE_URL                  Better Auth login — a DIFFERENT role from DATABASE_URL
AUTH_DB_ROLE=better_auth_runtime   must match the AUTH_DATABASE_URL username
AUTH_DB_SCHEMA=better_auth
DATABASE_TARGET_FINGERPRINT        npm run auth:target-fingerprint
BETTER_AUTH_SECRET                 >= 32 characters
APP_URL                            bare HTTPS origin — no path, query or fragment
UPLOAD_INTENT_SECRET
DB_APP_ROLE=authenticated          row-level security; production refuses to start without it
CRON_SECRET                        not fatal, but every scheduled job 503s without it
```

Two rules bite most often:

- **Environment variables are frozen into a deployment.** Setting or changing one does nothing to a
  deployment that already exists. **Redeploy.**
- **Production and Preview hold separate values.** A variable ticked only for Preview makes the
  preview URL work while the domain fails.

## §3 Verify the fix

```
npm run check:deploy                                  # uses APP_URL
npm run check:deploy -- --url https://your.domain     # explicit
npm run check:deploy -- --allow-degraded              # warnings tolerated, failures not
```

It is **read-only** — GET requests only, no deploy, no migration, no write — so it is safe against
Production. Exit codes: `0` pass, `1` a check failed, `2` it could not run.

It separates the failures that look alike:

| output | cause |
| --- | --- |
| `code deployment_not_found` | layer ① — the domain does not reach a deployment |
| `code access_blocked` | Vercel Deployment Protection / SSO is intercepting the check |
| `code runtime_error` | layer ③ — an HTML 500; read the runtime logs |
| `failing runtime_configuration:…` | a missing variable, named |
| `code not_json` | the host answered with a page, not the endpoint |

`degraded` is the normal state of a deployment with no SMS, payments or storage configured. It fails
the check unless you pass `--allow-degraded`, so the default is to look at it rather than assume.

## Standing rules

- A green build, a green CI run and a `READY` deployment are **not** evidence that the domain serves
  the application. Only asking the hostname is. This is `docs/operations/vercel-runtime.md` step 5,
  now automated as `npm run check:deploy`.
- Do not fix a layer-① failure by editing application code. There is nothing in the code to fix.
- Do not disable a boot-time check to get the site up. Each one is a security control: the RLS role,
  the dedicated Better Auth role, the same-database rule, HTTPS on `APP_URL`.
