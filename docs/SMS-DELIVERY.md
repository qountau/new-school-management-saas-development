# SMS delivery (Beem Africa)

ShuleDesk has two server-only Beem paths:

1. The outbox worker claims queued rows atomically through the dedicated `sms_service` role. Each row receives an unguessable claim token. Provider calls run outside database transactions with a maximum batch of 15 and concurrency of 3. Reporting requires the matching token.
2. Owner setup delivery obtains only the named profile's phone/display name through `sms_setup_recipient(uuid)`; the SMS role has no direct profile, student, finance, auth, storage, or settlement table access.

## Configuration

```text
SMS_DISPATCH_ENABLED=on
BEEM_API_KEY=...
BEEM_SECRET_KEY=...
BEEM_SENDER_ID=ShuleDesk
SMS_DISPATCH_LIMIT=15
CRON_SECRET=...
```

Sender IDs must be 3–11 alphanumeric characters. Health reports credentials, sender validity, dispatch enablement, and configured-but-unverified provider state separately. Configuration does not prove provider acceptance or delivery.

The Vercel fallback invokes `/api/cron/sms` daily with `Authorization: Bearer $CRON_SECRET`. More frequent scheduling requires an owner-approved plan/budget decision; repository configuration does not assume it.

## Reliability contract

- Claim, provider request, and result reporting are separate operations.
- A stale or unrelated worker cannot report another worker's claim.
- A provider HTTP rejection becomes `failed` with a stable sanitized category.
- A timeout/network failure becomes `ambiguous`, not a confirmed rejection and not an automatic retry.
- If a worker disappears after marking delivery started, recovery moves the row to `ambiguous`; it is never blindly requeued.
- A crash before provider delivery begins may requeue until the attempt cap.
- Every settled task is inspected; database reporting failures contribute to the failed counter and remain recoverable.
- Recipient details, message bodies, credentials, authorization headers, and raw provider payloads are not logged.

Provider doubles and database tests establish code behavior only. Actual Beem acceptance and delivery evidence remain owner-controlled.
