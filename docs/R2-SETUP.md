# Cloudflare R2 private file storage

ShuleDesk stores documents only in a private Cloudflare R2 bucket. Browsers use short-lived constrained upload/download signatures after tenant authorization; no object URL is public.

## Configuration

1. Create a private bucket. Do not enable `r2.dev` or public access.
2. Create a bucket-scoped Object Read & Write token.
3. Set server-only `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `R2_BUCKET`.
4. Allow `PUT` from the exact application origins with headers `content-type` and `x-amz-checksum-sha256`. Do not use wildcard Production origins.
5. Run `npm run r2:selftest` only against an approved non-Production bucket, then test an authorized upload/download in Preview.
6. Confirm `/api/health` reports storage as `configured_unverified` before acceptance; `ok` is intentionally not reported from configuration alone. Partial/malformed account or bucket configuration makes readiness unhealthy.

Record non-secret evidence: environment name and deployment commit, bucket name, private/public-access state, token scope (never its value), exact CORS origins/methods/headers, self-test command/exit code, authorized and unauthorized browser results, checksum/size results, deletion/retry result, cleanup dry-run counts, and timestamps. Remove the self-test object afterward. Do not use Production credentials or data for acceptance.

## Upload and quota lifecycle

Before signing an upload, PostgreSQL atomically reserves the declared byte count for the school. Concurrent requests therefore cannot bypass quota. The reservation binds school, actor, object key, MIME type, size and SHA-256 and expires if unused. Objects remain under `uploads/<school-id>/`; retries are idempotent and a rejected or expired upload releases its reservation.

**Integrity, and the R2 limitation you need to know about.** The approved SHA-256 is part of the
**presigned PUT**: the browser sends `x-amz-checksum-sha256` and R2 refuses to store bytes that do
not hash to the approved digest. `npm run r2:selftest` asserts exactly that
(*"upload whose bytes differ from the approved SHA-256 is refused"*). That is the binding that
actually protects a school document.

**Cloudflare R2 does not return `ChecksumSHA256` on `HeadObject`.** Measured by the owner on
2026-12-03: a `HEAD` with `ChecksumMode=ENABLED` comes back with `ContentType`, `ContentLength`,
`ETag`, `LastModified` and no checksum field. (R2 supports checksums for multipart/composite
uploads, not full-object SHA-256 on HEAD.) So `confirmUpload` treats the read-back digest as
**optional**:

| Provider returns | `confirmUpload` |
| --- | --- |
| a digest that matches the approval | recorded |
| a digest that differs | **refused**, object removed, reservation released |
| no digest (the R2 case) | **recorded**, and a `[files] upload confirmed without a provider checksum on HEAD` warning is logged |

An absent digest is therefore accepted but never silent. What is lost is the second, independent
read-back confirmation — not the binding. The warning is the signal to watch if you ever want to
know a provider has stopped offering it.

**Acceptance step (a release gate, not a suggestion — it still matters).** Run the probe against the real bucket:

```bash
R2_ACCOUNT_ID=… R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… R2_BUCKET=… \
  APP_URL=https://your-app.example npm run r2:selftest
```

Three lines decide whether uploads can work at all:

* `PASS  HEAD returns x-amz-checksum-sha256 …` — informational on R2 today: it is expected to report
  *"the bucket returned NO checksum"*, which is accepted by design (above). If it ever starts
  passing, nothing needs to change; the read-back confirmation simply becomes available again.
* `PASS  upload whose bytes differ from the approved SHA-256 is refused` — **this one must pass.**
  It is the document binding. If it fails, do not enable uploads.
* `PASS  the bucket is private` and the CORS checks — must pass before the browser can upload at all.

The upload intent (the token carried between prepare and confirm) is signed with its own server-only key, `UPLOAD_INTENT_SECRET` — never `BETTER_AUTH_SECRET`. If it is unset or shorter than 32 characters, uploads are refused with `Server is not configured` and `/api/health` reports `runtime_configuration` as an error.

## Deletion lifecycle

Deletion immediately changes metadata from `active` to `pending`, so the document disappears from lists/downloads. Metadata is retained for audit/retry. Successful R2 removal marks it `deleted`; failures become `failed` and a bounded worker retries them. The app never treats a failed object deletion as a successful metadata purge.

## Cleanup cron

`/api/cron/r2-cleanup` is authenticated with `CRON_SECRET`, lease-guarded and bounded to one R2 page (maximum 500 objects) plus 20 deletion retries per normal run. It deletes only old, unreferenced objects under `uploads/` after the configured grace period and persists a continuation cursor.

`?dry_run=true` is strictly read-only: it does not acquire/release a lease, write an audit run, claim/finalize deletion jobs, delete objects, or advance a cursor. It reports orphan and retryable-job counts from read-only queries. Regression coverage is in `tests/unit/storage-cleanup-runner.test.mjs`.

Never use a broad bucket lifecycle rule for `uploads/`; it could delete referenced documents. Never test destructive cleanup against Production.

## Current limitations

Virus scanning and image transformations are not included. Repository/local S3 acceptance does not prove Cloudflare behavior. Live private access, least-privilege token scope, exact-origin CORS, checksum support, upload/download authorization, deletion retry and multi-page cleanup must be verified against the selected non-Production R2 bucket before release.
