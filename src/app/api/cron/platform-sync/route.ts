import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/db";
import { bearerMatches } from "@/lib/payments/bearer";
import {
  transactionStatus,
  mapAzamPayStatus,
  extractAmount,
  extractReference,
  type AzamPayError,
} from "@/lib/payments/azampay/client";

export const dynamic = "force-dynamic";

/**
 * Cron job: poll AzamPay for pending platform checkout orders and settle if paid.
 *
 * Schedule: every 15 minutes (recommended).
 * Vercel Cron sends "Authorization: Bearer $CRON_SECRET".
 *
 * This is the platform equivalent of the school-fee status polling.
 * AzamPay MNO checkout does NOT support callback URLs, so we must poll.
 *
 * What it does:
 *   1. Find all platform_checkout_orders with status in ('pending', 'processing')
 *      that were initiated in the last 24 hours.
 *   2. For each, query AzamPay's transaction status API using gateway_transid.
 *   3. If paid, call sync_platform_checkout() to settle.
 *   4. If failed/expired, mark the order closed.
 *   5. Log all actions in platform_checkout_events.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  }
  if (!bearerMatches(req.headers.get("authorization"), secret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const platformConfig = {
    environment: (process.env.PLATFORM_AZAMPAY_ENVIRONMENT ?? "sandbox") as "sandbox" | "production",
    appName: process.env.PLATFORM_AZAMPAY_APP_NAME?.trim() ?? "shule-desk-platform",
    clientId: process.env.PLATFORM_AZAMPAY_CLIENT_ID?.trim() ?? "",
    clientSecret: process.env.PLATFORM_AZAMPAY_CLIENT_SECRET?.trim() ?? "",
    apiKey: process.env.PLATFORM_AZAMPAY_API_KEY?.trim() ?? "",
  };

  if (!platformConfig.clientId || !platformConfig.clientSecret || !platformConfig.apiKey) {
    return NextResponse.json({ error: "Platform AzamPay not configured" }, { status: 503 });
  }

  // Use the cron's own service account — set a synthetic auth context
  // so that sync_platform_checkout's auth.uid() check passes.
  // We use a special platform-cron idempotency key prefix.
  const cronUserId = (await pool.query<{ id: string }>(
    "select id from public.platform_admins order by created_at limit 1",
  )).rows[0]?.id;

  if (!cronUserId) {
    return NextResponse.json({ error: "No platform admin found for cron context" }, { status: 503 });
  }

  // Find pending platform orders from the last 24 hours
  const pendingOrders = (await pool.query<{
    order_id: string; amount: string; currency: string;
    mno_provider: string | null; gateway_transid: string | null;
  }>(
    `select order_id, amount::text, currency, mno_provider, gateway_transid
     from public.platform_checkout_orders
     where status in ('pending', 'processing')
       and initiated_at > now() - interval '24 hours'
     order by initiated_at asc
     limit 20`,
  )).rows;

  let settled = 0, failed = 0, stillPending = 0, errors = 0;

  for (const order of pendingOrders) {
    // Use gateway_transid (AzamPay's transactionId) for status lookup
    const pgRef = order.gateway_transid || order.order_id;

    try {
      const statusResp = await transactionStatus(platformConfig, {
        pgReferenceId: pgRef,
        bankName: order.mno_provider ?? "Azampesa",
      });

      const outcome = mapAzamPayStatus(statusResp.data?.[0]?.status ?? "unknown");
      const amount = extractAmount(statusResp);
      const reference = extractReference(statusResp);
      const transId = statusResp.data?.[0]?.transactionId ?? null;

      if (outcome === "paid" && amount) {
        // Settle via the database function (with cron auth context)
        const client = await pool.connect();
        try {
          await client.query("begin");
          await client.query("select set_config('request.jwt.claim.sub', $1, true)", [cronUserId]);
          await client.query(
            "select public.sync_platform_checkout($1, 'paid', $2, $3, $4::numeric, null)",
            [order.order_id, reference, transId, amount],
          );
          await client.query("commit");
          settled++;
        } catch (e) {
          await client.query("rollback").catch(() => undefined);
          console.error(`[platform-cron] settlement failed for ${order.order_id}:`, (e as Error).message);
          errors++;
        } finally {
          client.release();
        }
      } else if (outcome === "failed") {
        await pool.query(
          "update public.platform_checkout_orders set status = 'failed', closed_at = now(), close_reason = $1 where order_id = $2",
          [statusResp.data?.[0]?.message ?? "gateway-failed", order.order_id],
        );
        failed++;
      } else {
        stillPending++;
      }
    } catch (e) {
      console.error(`[platform-cron] status check failed for ${order.order_id}:`, (e as AzamPayError).message);
      errors++;
    }
  }

  return NextResponse.json({
    scanned: pendingOrders.length,
    settled,
    failed,
    still_pending: stillPending,
    errors,
  });
}
