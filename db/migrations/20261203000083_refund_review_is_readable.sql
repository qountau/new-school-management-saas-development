-- S2-065: the person who must release a refund could not see the queue.
--
-- The review queue was readable only with `finance.record_payment`. The headmaster -- who alone
-- holds `finance.approve_refund`, and therefore who alone may complete a refund (S2-063) -- holds
-- neither, so:
--
--   headmaster: finance.view = true, finance.record_payment = false
--   select from public.unmatched_payments as the headmaster -> 0 rows (RLS), not an error
--
-- The page had the same gate, so the completion control never rendered. A refund could only be
-- finished by the owner. Measured in the browser suite: the headmaster saw no "Confirm refund
-- completed" button, and the failing assertion was the only reason this surfaced at all.
--
-- Reading the queue is finance.view work. Deciding a charge (applied/dismissed/request refund) is
-- `finance.record_payment`, and completing a refund is `finance.approve_refund`; those stay
-- where they are, enforced by the functions, and the page hides each control accordingly.

drop policy if exists unmatched_payments_read on public.unmatched_payments;

create policy unmatched_payments_read on public.unmatched_payments
  for select
  to authenticated
  using (
    public.is_platform_admin()
    or (
      domain = 'school_fee'
      and (
        -- the desk that records money reviews provider observations
        public.has_permission(school_id, 'finance.record_payment')
        -- the desk that returns money must be able to see what it is returning
        or public.has_permission(school_id, 'finance.approve_refund')
        -- and any finance reader may look, to answer a parent's question
        or public.has_permission(school_id, 'finance.view')
      )
    )
    or (
      domain = 'platform_subscription'
      and public.is_school_member(school_id)
      and public.has_permission(school_id, 'settings.manage')
    )
  );

-- The resolutions log already cascades through its own EXISTS policy on unmatched_payments, so
-- it needs no change: once the queue row is visible, its history is too. (Verified rather than
-- assumed -- re-declaring it would have been a no-op with a cost.)
