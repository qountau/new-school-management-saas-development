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

/**
 * Capability lookup by the secret public_token.
 *
 * Section 3 F1: this used to read platform_checkout_orders on the raw pool. The
 * pool authenticates as the NOINHERIT runtime login, whose provisioned contract
 * is zero direct table grants, so on a correctly provisioned database every call
 * failed with 42501 - the public status page, the browser poll and the webhook's
 * own lookup. The read now goes through a SECURITY DEFINER capability function
 * (public.public_platform_order), exactly like publicOrder() for school fees. The
 * token remains the only credential and the projection stays allow-listed.
 */
export async function getPlatformOrderView(token: string): Promise<PlatformOrderView | null> {
  if (!TOKEN_FORMAT.test(token)) return null;
  const r = await pool.query<{ o: PlatformOrderView | null }>(
    "select public.public_platform_order($1) as o",
    [token],
  );
  return r.rows[0]?.o ?? null;
}

/**
 * Order reference -> the fields the settlement module needs.
 *
 * Section 3 F1: same defect, same fix, for the provider webhook's own lookup. The
 * webhook is already authenticated by its bearer secret; this function is not
 * granted to `authenticated`, only to the runtime logins.
 */
/**
 * The webhook needs the owning school, the invoice and the amount so it can hand the
 * order to reconcilePlatformOrder; that is a subset of the same projection.
 */
export type PlatformOrderReference = Pick<
  PlatformOrderView,
  "order_id" | "school_id" | "invoice_id" | "amount" | "currency" | "mno_provider" | "gateway_transid"
> & { status: string };

export async function getPlatformOrderByReference(orderId: string): Promise<PlatformOrderReference | null> {
  const r = await pool.query<{ o: PlatformOrderReference | null }>(
    "select public.platform_order_by_reference($1) as o",
    [orderId],
  );
  return r.rows[0]?.o ?? null;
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
