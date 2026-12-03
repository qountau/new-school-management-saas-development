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

The Vercel fallback invokes `/api/cron/sms` daily at 02:45 UTC with `Authorization: Bearer $CRON_SECRET`, after invoices at 02:00 and reminder generation at 02:30. Newly generated daily reminders therefore wait at most 15 scheduled minutes. More frequent processing requires owner verification of the effective Vercel plan and an approved plan/budget decision; a repository schedule alone is not evidence that Production execution occurred.

## Reliability contract

- Claim, provider request, and result reporting are separate operations.
- A stale or unrelated worker cannot report another worker's claim.
- A valid 2xx response with a provider request identifier becomes `accepted`. This means Beem accepted the API request; it does not mean handset delivery.
- A non-timeout 4xx response becomes `failed` with a stable sanitized rejection category.
- A 5xx, timeout, network failure, unparseable 2xx, or 2xx without a request identifier becomes `ambiguous`, not a confirmed rejection and not an automatic retry.
- If a worker disappears after marking delivery started, recovery moves the row to `ambiguous`; it is never blindly requeued.
- A crash before provider delivery begins may requeue until the attempt cap.
- Provider submission and database reporting have separate error boundaries. If reporting fails after acceptance, the known acceptance is retained in process evidence and the claim remains recoverable; it is never reclassified as rejection or automatically resent.
- Every settled task is inspected; database reporting failures contribute to the failed counter and remain recoverable.
- Monthly quota is reserved atomically in PostgreSQL when each SMS outbox row is inserted. Queued, processing, accepted, legacy sent, and ambiguous rows consume quota; a definite failed/rejected row releases it.
- Student, staff, and SMS counters are updated by database triggers under row-level serialization, so concurrent requests cannot consume the same final plan slot.
- `usage_counts(school)` is tenant-authorized for that school's members and platform administrators; private trigger helpers are not executable by application roles.
- Recipient details, message bodies, credentials, authorization headers, and raw provider payloads are not logged.

Provider doubles and database tests establish code behavior only. The repository validates transport status and a bounded provider request identifier, but an authoritative account-specific Beem response schema was not available in this environment; positive/negative body indicators remain `BLOCKED — EXTERNAL ACCESS REQUIRED` rather than invented. Actual Beem acceptance and handset-delivery evidence remain owner-controlled.
