-- Section 4, cycle 11 — finding C11-01 (Medium).
--
-- A platform-checkout capability token outlived the checkout by an unbounded amount of time.
--
-- MEASURED before the change. The browser keeps `shuledesk:platform-order:<schoolId>` in
-- localStorage so a pending mobile-money payment survives a reload (a legitimate need). The
-- component removes that entry when the order reaches a terminal state EXCEPT when it is
-- 'expired', where it is kept on purpose so a late payment still finds its order. That
-- deliberate exception is fine. The function underneath it was not: public_platform_order had
-- no recovery window at all, so the token answered forever.
--
--   live order:    {"amount":"50000.00","status":"pending","school_id":"aba9…","invoice_id":"0319…",
--                   "invoice_number":"PSI-38b44700","window_ends_at":"…"}
--   order closed TWO HOURS AGO:
--                  {"status":"expired","school_id":true,"invoice_number":"PSI-8dbbb712","amount":"50000.00"}
--
-- POST /api/payments/platform/poll-status is unauthenticated: the 32-hex token IS the
-- credential. So a device handed to another person, a shared browser, or a token read out of
-- storage still yielded the school UUID, the subscription invoice number, the exact amount and
-- the payment window of the previous user's school, indefinitely, after logout.
--
-- Two halves of the fix, and both are needed:
--   1. the read is bounded — an order that has been closed for more than 24 hours (or one that
--      was refused, 'cancelled') returns null, i.e. 404. 24 hours is long enough for the late
--      payment it exists to catch: a payment arrives at most one reconciliation cycle after the
--      window closes, and reconciled late payments are visible for the full day after that.
--   2. the page no longer keeps a token it can no longer use — the component drops the stored
--      token once that window has passed.
--
-- Not changed: the projection still includes school_id and invoice_id. The portal renders them
-- and the checkout needs invoice_id; with the 24-hour bound the token is a short-lived
-- capability rather than a permanent record. Recorded as a backlog item, not a finding.

-- 1. Re-affirm every statement of the function, because this rewrites its body.
create or replace function public.public_platform_order(p_token text)
returns jsonb
language sql
security definer
set search_path = ''
stable
as $$
  select to_jsonb(v)
    from (
      select o.order_id,
             o.school_id,
             o.invoice_id,
             o.status,
             o.amount::text   as amount,
             o.currency::text as currency,
             o.mno_provider,
             o.gateway_transid,
             i.invoice_number,
             (select pr.receipt_number
                from public.platform_subscription_payments psp
                join public.platform_receipts pr on pr.payment_id = psp.id
               where psp.order_id = o.order_id
               limit 1) as receipt_number,
             (o.next_check_at is not null and (o.status in ('pending', 'processing')
                or (o.status = 'expired' and o.closed_at > now() - interval '24 hours'))) as reconciling,
             o.next_check_at::text as next_check_at,
             o.check_attempts,
             o.window_ends_at::text as window_ends_at,
             (select u.status
                from public.unmatched_payments u
               where u.domain = 'platform_subscription' and u.order_id = o.order_id) as late_payment_review
        from public.platform_checkout_orders o
        left join public.platform_subscription_invoices i on i.id = o.invoice_id
       where o.public_token = p_token
         -- C11-01: the capability expires with its recovery window.
         and (
           (o.status in ('pending', 'processing')
             and (o.window_ends_at is null or o.window_ends_at > now() - interval '24 hours'))
           or (o.status = 'paid'
             and (o.closed_at is null or o.closed_at > now() - interval '24 hours'))
           or (o.status = 'expired'
             and (o.closed_at is null or o.closed_at > now() - interval '24 hours'))
         )
    ) v
$$;

revoke all on function public.public_platform_order(text) from public, anon;
grant execute on function public.public_platform_order(text) to authenticated;

comment on function public.public_platform_order(text) is
  'Capability read for the public platform checkout page. The token is the credential and it is '
  'valid only while the order is live or within 24 hours of being closed (C11-01); after that '
  'the token is not a record of the previous user''s school, invoice or amount.';

-- 2. 'cancelled' and 'failed' orders are refused outright: there is no late payment to recover
--    for an order the operator cancelled, so no window is warranted. Covered by the WHERE above.
