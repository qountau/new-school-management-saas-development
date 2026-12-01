import { NextResponse } from "next/server";
import { pool } from "@/db";

export const dynamic = "force-dynamic";

/**
 * GET /api/payments/platform/status/[token]
 *
 * Public status poll for platform subscription payment checkout.
 * The random public_token in the URL is the only capability.
 *
 * This is SEPARATE from the school-fee status endpoint (/api/payments/status/[token]).
 * It reads platform_checkout_orders, NOT gateway_orders.
 *
 * Returns: { status, order_id, invoice_number, amount, currency, provider }
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params;

  // Validate token format (32 hex chars)
  if (!/^[0-9a-f]{32}$/i.test(token)) {
    return new NextResponse("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  const order = (await pool.query<{
    order_id: string; status: string; amount: string; currency: string;
    mno_provider: string | null; invoice_number: string | null;
    receipt_number: string | null;
  }>(
    `select o.order_id, o.status, o.amount::text, o.currency, o.mno_provider,
            i.invoice_number,
            (select pr.receipt_number
             from public.platform_subscription_payments psp
             join public.platform_receipts pr on pr.payment_id = psp.id
             where psp.order_id = o.order_id
             limit 1) as receipt_number
     from public.platform_checkout_orders o
     left join public.platform_subscription_invoices i on i.id = o.invoice_id
     where o.public_token = $1`,
    [token],
  )).rows[0];

  if (!order) {
    return new NextResponse("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  return NextResponse.json(
    {
      status: order.status,
      order_id: order.order_id,
      invoice_number: order.invoice_number,
      receipt_number: order.receipt_number,
      amount: order.amount,
      currency: order.currency,
      provider: order.mno_provider,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
