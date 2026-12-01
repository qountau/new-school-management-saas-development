# SMS delivery (Beem Africa)

Two paths use Beem:

1. **Message outbox worker** (`message_outbox` rows → real SMS). `send_message()` only queues rows; nothing was
   delivered until this worker was added. `src/app/api/cron/sms/route.ts` claims queued `sms` rows (atomic
   `FOR UPDATE SKIP LOCKED`, stale claims recovered after 30 minutes, attempts capped at 3), sends them through
   `https://apisms.beem.africa/v1/send` and reports each result with `report_sms_delivery()`.
2. **One-time owner setup links** (platform console). Creating a school for a new owner, or clicking "new setup
   link" for an existing owner, sends the `/reset/<token>` link by SMS to the profile phone when Beem is
   configured. If no phone is saved or the send fails, the link is still shown once in the console for manual
   hand-off (WhatsApp/Copy).

## Configuration

```
SMS_DISPATCH_ENABLED=on          # turns the outbox worker on (one-off setup links only need the credentials)
BEEM_API_KEY=...
BEEM_SECRET_KEY=...              # BEEM_API_SECRET is accepted as an alias
BEEM_SENDER_ID=...               # approved Beem sender ID, max 11 chars
SMS_DISPATCH_LIMIT=50            # optional; 1..200, default 50 per run
CRON_SECRET=...                  # required by the cron route
```

Cron: `/api/cron/sms` runs every 5 minutes (see `vercel.json`). Vercel calls it as `GET` with
`Authorization: Bearer $CRON_SECRET`. Without `SMS_DISPATCH_ENABLED=on` or without credentials it answers `503` and
leaves every message `queued`; it never silently drops messages and never marks an undelivered message as sent.

## Notes
- Recipient phones are normalised to international digits without `+` (`255712345678`) before sending.
- Messages with non-ASCII text are sent with `encoding=8` (UCS-2); otherwise `encoding=0` (GSM-7).
- The monthly plan quota (`school_subscriptions.max_sms_per_month`, enforced by `assert_sms_limit()`) counts
  `queued`, `processing` and `sent` rows, so a school cannot queue more SMS than its plan allows even before the
  worker catches up.
- Every claim/report/recovery path is SECURITY DEFINER and returns only what a sender needs; `message_outbox`
  itself remains staff/guardian-scoped by RLS.
- Setup links contain the raw reset token by design: single use, 72 hours, hashed at rest, sessions bumped on use.
  Do not paste them into logs; Beem delivery failures are logged without the body.
