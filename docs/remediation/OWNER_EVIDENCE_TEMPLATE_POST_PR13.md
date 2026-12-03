# Owner-controlled evidence template — current post-PR #14 baseline

**Release state:** NOT READY FOR PRODUCTION  
**Repository baseline:** `e4aac404049e7caf02ad09ca92431b2324d12f68` (tree `942acc8d40d52430c814203e5b3d847edad6866a`; 57 migrations)
**Rule:** record observed evidence; never paste credentials, tokens, private keys, full connection strings, personal data, or payment secrets.

For every section record: executor and independent witness; UTC timestamp; environment/project identifier (non-secret); immutable screenshot/export/artifact location; exact configuration tested; positive result; negative/fail-closed result; cleanup; incident/reference ID; reviewer decision.

## GitHub governance (GOV-001/GOV-002)

- Export effective rulesets/classic protection for `master`, including bypass actors.
- Show all six required checks, up-to-date/head requirement, conversation resolution, and at least one non-author approval.
- Attempt a disposable PR merge with a required check failing or skipped; attach the blocked result.
- Attempt author-only approval/merge; attach the blocked result.
- Attach an independent review submitted against the exact candidate SHA.
- Do not weaken rules or merge the remediation PR merely to collect evidence.

## Neon PostgreSQL

- Record project/branch/region and pooled/direct endpoint roles with secrets redacted.
- Prove runtime roles are non-owner, non-superuser and cannot bypass RLS.
- Run fresh-install, current-master-to-candidate upgrade, and idempotent migration checks on disposable branches.
- Prove tenant-negative access and backup/PITR status; record restore drill evidence.

## Vercel / Production HTTPS

- Record project, production alias, immutable deployment ID/SHA, Node runtime and environment-variable names only.
- Prove `next build`/startup fail closed when restricted DB/auth configuration is absent.
- Record HTTPS, Secure cookies, origin rejection, security headers, health checks and rollback drill.
- Confirm no Preview result is labelled Production evidence.

## SMTP

- Record provider/account domain with secrets and recipient data redacted.
- Prove authenticated send, controlled rejection/failure, retry limits, deduplication and delivery-event provenance.
- Attach provider event IDs; do not claim delivery from local queue state.

## Cloudflare R2

- Record bucket/region/CORS/lifecycle and scoped credential policy with secrets redacted.
- Prove signed upload/download expiry, wrong-key/tenant denial, size/hash mismatch, delete and failed-delete retry.
- Attach object metadata/event IDs; local S3 acceptance is repository evidence only.

## AzamPay

- Record sandbox/production mode, merchant identity and callback URL with secrets redacted.
- Prove pending, provider-confirmed, failed, amount/currency/reference mismatch, replay and reconciliation paths.
- Attach provider transaction/event IDs. Never create a real charge solely for audit evidence without owner approval.

## Beem SMS

- Record sender ID/environment with secrets and phone numbers redacted.
- Prove accepted, delivered-provider-event, failed, retry-exhausted and deduplicated outcomes.
- Attach provider message/event IDs; queued state is not delivery evidence.

## Schedulers

- Record Vercel Cron/external scheduler export, authentication mechanism and timezone.
- Prove authenticated execution, unauthenticated rejection, overlap/concurrency control, retry and stale-job recovery for payment reconciliation and communications dispatch.

## Platform MFA

- Use a dedicated non-owner test administrator; never share seed or recovery codes.
- Prove enrollment, valid TOTP, invalid code, replay rejection, recovery-code single use, lockout/rate limit, fresh step-up and sensitive-action enforcement.
- Attach redacted audit rows and session-assurance evidence.

## Sign-off

- Repository candidate SHA:
- Hosted run IDs:
- Application checklist artifact:
- Independent reviewer and decision:
- Open exceptions with owner/date:
- Final decision (must remain NOT READY if any required section is absent):
