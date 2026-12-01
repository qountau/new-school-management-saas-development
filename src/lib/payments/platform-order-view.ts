import "server-only";
import { pool } from "@/db";

export type PlatformOrderView = {
  order_id: string;
  school_id: string;
  invoice_id: string;
  status: string;
  amount: string;
  currency: string;
  mno_provider: string | null;
  gateway_transid: string | null;
  invoice_number: string | null;
  receipt_number: string | null;
  /** The server is still checking with the provider on the customer's behalf. */
  reconciling: boolean;
  next_check_at: string | null;
  check_attempts: number;
  window_ends_at: string | null;
  /** A genuine charge arrived after the order was closed and is waiting for staff review. */
  late_payment_review: "pending_review" | "applied" | "refund_required" | "dismissed" | null;
};

export const TOKEN_FORMAT = /^[0-9a-f]{32}$/i;

/** Capability lookup by the secret public_token.  Never exposes internal ids beyond what the payer owns. */
export async function getPlatformOrderView(token: string): Promise<PlatformOrderView | null> {
  if (!TOKEN_FORMAT.test(token)) return null;
  const r = await pool.query<PlatformOrderView>(
    `select o.order_id, o.school_id, o.invoice_id, o.status, o.amount::text, o.currency::text,
            o.mno_provider, o.gateway_transid, i.invoice_number,
            (select pr.receipt_number from public.platform_subscription_payments psp
               join public.platform_receipts pr on pr.payment_id = psp.id
              where psp.order_id = o.order_id limit 1) as receipt_number,
            (o.next_check_at is not null and (o.status in ('pending','processing')
               or (o.status = 'expired' and o.closed_at > now() - interval '24 hours'))) as reconciling,
            o.next_check_at::text, o.check_attempts, o.window_ends_at::text,
            (select u.status from public.unmatched_payments u
              where u.domain = 'platform_subscription' and u.order_id = o.order_id) as late_payment_review
       from public.platform_checkout_orders o
       left join public.platform_subscription_invoices i on i.id = o.invoice_id
      where o.public_token = $1`,
    [token],
  );
  return r.rows[0] ?? null;
}

/** Public JSON shape (no school/invoice ids, no provider transaction ids). */
export function publicOrderJson(o: PlatformOrderView) {
  return {
    order_id: o.order_id,
    status: o.status,
    amount: o.amount,
    currency: o.currency,
    provider: o.mno_provider,
    invoice_number: o.invoice_number,
    receipt_number: o.receipt_number,
    reconciling: o.reconciling,
    next_check_at: o.next_check_at,
    check_attempts: o.check_attempts,
    window_ends_at: o.window_ends_at,
    late_payment_review: o.late_payment_review,
  };
}
