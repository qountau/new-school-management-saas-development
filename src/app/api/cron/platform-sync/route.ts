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
 * Cron: poll AzamPay for pending platform checkout orders and settle if paid.
 *
 * Schedule: daily (Vercel Hobby plan). For more frequent polling,
 * upgrade to Vercel Pro or use an external scheduler.
 *
 * Processes ALL pending orders (no 24-hour cutoff), in batches of 50.
 * Orders that fail verification are logged and retried on the next run.
 *
 * TRUSTED SETTLEMENT: Uses the token-based flow:
 *   1. Verify with AzamPay status API
 *   2. Issue one-time settlement token
 *   3. Call settle_verified_platform_order(token)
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
    appName: process.env.PLATFORM_AZAMPAY_APP_NAME?.trim() ?? "",
    clientId: process.env.PLATFORM_AZAMPAY_CLIENT_ID?.trim() ?? "",
    clientSecret: process.env.PLATFORM_AZAMPAY_CLIENT_SECRET?.trim() ?? "",
    apiKey: process.env.PLATFORM_AZAMPAY_API_KEY?.trim() ?? "",
  };

  if (!platformConfig.clientId || !platformConfig.clientSecret || !platformConfig.apiKey) {
    return NextResponse.json({ error: "Platform AzamPay not configured" }, { status: 503 });
  }

  // Get platform admin user_id (NOT id — platform_admins uses user_id as PK)
  const adminRow = (await pool.query<{ user_id: string }>(
    "select user_id from public.platform_admins order by created_at limit 1",
  )).rows[0];

  if (!adminRow) {
    return NextResponse.json({ error: "No platform admin configured" }, { status: 503 });
  }
  const adminUserId = adminRow.user_id;

  // Clean up expired settlement tokens
  await pool.query("select public.cleanup_settlement_tokens()").catch(() => undefined);

  // Find ALL pending platform orders (no time cutoff — process everything)
  const pendingOrders = (await pool.query<{
    order_id: string; amount: string; currency: string;
    mno_provider: string | null; gateway_transid: string | null;
    school_id: string;
  }>(
    `select order_id, amount::text, currency, mno_provider, gateway_transid, school_id
     from public.platform_checkout_orders
     where status in ('pending', 'processing')
     order by initiated_at asc
     limit 50`,
  )).rows;

  let settled = 0, failed = 0, stillPending = 0, errors = 0;

  for (const order of pendingOrders) {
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
        // TRUSTED SETTLEMENT via token
        const client = await pool.connect();
        try {
          await client.query("begin");
          const appRole = process.env.DB_APP_ROLE;
          if (appRole) {
            await client.query(`set local role ${appRole}`);
          }
          await client.query("select set_config('request.jwt.claim.sub', $1, true)", [adminUserId]);

          const tokenResult = await client.query<{ token: string }>(
            "select public.issue_settlement_token($1, $2, $3, $4, $5, 'platform_subscription') as token",
            [order.school_id, order.order_id, amount, transId, reference],
          );
          const token = tokenResult.rows[0]?.token;
          if (!token) throw new Error("Failed to issue settlement token");

          await client.query(
            "select public.settle_verified_platform_order($1)",
            [token],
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
    remaining: pendingOrders.length >= 50 ? "more_pending" : "all_processed",
  });
}
