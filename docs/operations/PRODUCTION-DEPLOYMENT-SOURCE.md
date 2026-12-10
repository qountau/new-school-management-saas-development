# Production has not been built from `master`

Written after `master` contained a fix that the live site did not have, and nothing anywhere said so.
Two things were green and one was wrong: CI was green, the Vercel project was healthy, and the
domain was serving a build made weeks earlier.

## The evidence, from the repository itself

Every commit that reached `master` through a merge had **no Vercel check-run**, while every pull
request head commit had one:

```
4a861a3  master merge   -> required checks, CI only.        no Vercel check
950349e  master merge   -> required checks, CI only.        no Vercel check
b4383bc  master merge   -> required checks, CI only.        no Vercel check
d80e956  master merge   -> required checks, CI only.        no Vercel check
c08d15c  master merge   -> required checks, CI only.        no Vercel check

9973251  PR head        -> ..., vercel                     Vercel check present
9ab9925  PR head        -> ..., vercel                     Vercel check present
```

A Vercel check-run appears on a commit when Vercel *builds* that commit. The pattern says: Vercel
builds pull requests and has not built `master` since well before `c08d15c`.

GitHub's deployment record is empty for this repository (`GET /repos/:owner/:repo/deployments`
returns `0`), which is consistent with a Git integration that is no longer creating deployments.

The consequence, measured: `/api/health` kept answering `required_configuration_missing` **with no
`missing` array** — a field that had been on `master` since `9fc490a`. A build without the field
cannot have come from `master`. No amount of adding environment variables could change it.

## Why "Redeploy" did not help

`Redeploy` in Vercel rebuilds **a specific deployment**, which is to say a specific commit. If that
deployment was built from an old commit, redeploying it produces a fresh build of old code. The
button is not "deploy the latest branch".

## The fix — in Vercel, in this order

1. **Project → Settings → Git → Production Branch.** Must be `master`. If it is empty or points at a
   branch that no longer exists, no push will ever produce a Production deployment.
2. **Project → Settings → Git → Ignored Build Step.** Must be empty, or `exit 1` (meaning "never
   skip"). A command that exits 0 skips the build and logs *"The Deployment has been canceled
   because the Ignored Build Step command exited with code 0"* — searching the deployment log for
   `Ignored Build Step` is the fastest confirmation.
3. **Project → Settings → Git → Connected Git Repository.** Confirm it is this repository. If the
   integration was removed or reinstalled, reconnect it; granted scopes can be lost silently while
   the project keeps serving its last build.
4. **Deploy the current head explicitly**, which does not depend on the webhook at all:

   ```bash
   npx vercel --prod
   ```

   From a checkout of `master`. This builds the working tree and promotes it.
5. **Verify the commit is what you think it is:**

   ```bash
   curl -s -H "Authorization: Bearer $CRON_SECRET" \
     https://new-school-management-saas-development.vercel.app/api/health/variables
   ```

   `build.commitShort` must be the `master` head you expect. Also check
   `build.environment` — `preview` here means Production is serving a preview build.
6. **Then** re-check `/api/health`. Only now can an environment-variable answer mean anything.

## The permanent guard

`.github/workflows/ci.yml` runs `Production deployment is built from master` on every push to
`master`. It reads the check-runs for the commit and **fails when Vercel reported none**. That turns
this class of failure from "the site is quietly three weeks old" into a red mark on the commit itself.

It runs on `master` only and is deliberately not part of `Required checks`: a pull request cannot
control which Vercel project builds a branch, and a code-review gate must not fail for a reason the
author cannot act on.

## How to recognise it without this document

| observation | what it means |
| --- | --- |
| A feature merged to `master` is missing on the live site | production is older than `master` |
| `/api/health` lacks a field the code on `master` returns | same, and provable without any dashboard |
| No latest deployment on `master` in the Vercel list | the webhook never fired |
| Deployment log says *Ignored Build Step exited with code 0* | builds are being skipped by configuration |
| `build.environment: preview` on the production domain | the alias points at a preview build |

The general rule this incident teaches: **a green build is not evidence that the site is running that
build.** Only a value returned by the running server can tell you which revision it is.
