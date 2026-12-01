import { NextRequest, NextResponse } from "next/server";
import { getPlatformOrderView, publicOrderJson, TOKEN_FORMAT } from "@/lib/payments/platform-order-view";
import { reconcilePlatformOrder, withSettlementRole } from "@/lib/payments/platform-settlement";
import { MIN_BROWSER_POLL_GAP_SECONDS } from "@/lib/payments/platform-reconcile-core";

export const dynamic = "force-dynamic";
const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Browser status poll.  This is a CONVENIENCE: the server-side reconciliation
 * worker (cron/platform-sync) completes payments even if no browser is open.
 *
 *  - per-order COOLDOWN (platform_poll_allowed): at most one provider call per
 *    8s per order no matter how many tabs/clients poll;
 *  - uses the SAME settlement contract as cron and webhook;
 *  - it never expires an order on its own: the payment window is closed only
 *    after the provider confirms there was no payment (SQL record_platform_reconcile_result).
 */
export async function POST(req: NextRequest) {
  let body: { public_token?: string };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400, headers: NO_STORE });
  }
  const token = body.public_token;
  if (typeof token !== "string" || !TOKEN_FORMAT.test(token)) {
    return NextResponse.json({ error: "Invalid token format" }, { status: 400, headers: NO_STORE });
  }

  let order = await getPlatformOrderView(token);
  if (!order) return NextResponse.json({ error: "Order not found" }, { status: 404, headers: NO_STORE });

  if (order.status === "pending" || order.status === "processing") {
    const allowed = (await withSettlementRole((c) =>
      c.query<{ allowed: boolean }>("select public.platform_poll_allowed($1, make_interval(secs => $2)) as allowed",
        [order!.order_id, MIN_BROWSER_POLL_GAP_SECONDS]),
    )).rows[0]?.allowed;
    if (allowed) {
      try { await reconcilePlatformOrder(order, "poll"); }
      catch (e) { console.error("[platform-poll] reconcile failed", order.order_id, (e as Error).message); }
      order = (await getPlatformOrderView(token)) ?? order;
    }
  }
  return NextResponse.json(publicOrderJson(order), { headers: NO_STORE });
}
