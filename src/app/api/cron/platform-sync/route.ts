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
 * Schedule: daily (Vercel Hobby plan).
 *
 * FAIR QUEUE: Orders are sorted by last_checked_at ASC NULLS FIRST,
 * so orders that haven't been checked recently get priority. After each
 * check, last_checked_at is updated so the next run processes different orders.
 *
 * Processes up to 100 orders per run (2 batches of 50).
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  if (!bearerMatches(req.headers.get("authorization"), secret)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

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

  // Platform admin user_id for auth context
  const adminRow = (await pool.query<{ user_id: string }>(
    "select user_id from public.platform_admins order by created_at limit 1",
  )).rows[0];
  if (!adminRow) return NextResponse.json({ error: "No platform admin configured" }, { status: 503 });
  const adminUserId = adminRow.user_id;

  // Cleanup expired tokens
  await pool.query("select public.cleanup_settlement_tokens()").catch(() => undefined);

  let totalSettled = 0, totalFailed = 0, totalPending = 0, totalErrors = 0, totalScanned = 0;

  // Process in batches of 50, up to 2 batches per run
  for (let batch = 0; batch < 2; batch++) {
    const pendingOrders = (await pool.query<{
      order_id: string; amount: string; currency: string;
      mno_provider: string | null; gateway_transid: string | null; school_id: string;
    }>(
      `select order_id, amount::text, currency, mno_provider, gateway_transid, school_id
       from public.platform_checkout_orders
       where status in ('pending', 'processing')
       order by last_checked_at asc nulls first, initiated_at asc
       limit 50`,
    )).rows;

    if (pendingOrders.length === 0) break;
    totalScanned += pendingOrders.length;

    for (const order of pendingOrders) {
      // Update last_checked_at IMMEDIATELY so this order won't be re-selected
      // in the next batch even if we haven't finished processing it.
      await pool.query(
        "update public.platform_checkout_orders set last_checked_at = now() where order_id = $1",
        [order.order_id],
      );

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
          const client = await pool.connect();
          try {
            await client.query("begin");

            // STEP 1: Issue token as settlement_service (dedicated nologin role)
            await client.query("set local role settlement_service");
            const tokenResult = await client.query<{ token: string }>(
              "select public.issue_settlement_token($1, $2, $3, $4, $5, 'platform_subscription') as token",
              [order.school_id, order.order_id, amount, transId, reference],
            );
            const token = tokenResult.rows[0]?.token;
            if (!token) throw new Error("Failed to issue token");

            // STEP 2: Settle as authenticated with platform admin identity
            const appRole = process.env.DB_APP_ROLE ?? "authenticated";
            await client.query(`set local role ${appRole}`);
            await client.query("select set_config('request.jwt.claim.sub', $1, true)", [adminUserId]);

            await client.query("select public.settle_verified_platform_order($1)", [token]);
            await client.query("commit");
            totalSettled++;
          } catch (e) {
            await client.query("rollback").catch(() => undefined);
            console.error(`[platform-cron] settlement failed for ${order.order_id}:`, (e as Error).message);
            totalErrors++;
          } finally { client.release(); }
        } else if (outcome === "failed") {
          await pool.query(
            "update public.platform_checkout_orders set status = 'failed', closed_at = now(), close_reason = $1 where order_id = $2 and status in ('pending','processing')",
            [statusResp.data?.[0]?.message ?? "gateway-failed", order.order_id],
          );
          totalFailed++;
        } else {
          totalPending++;
        }
      } catch (e) {
        console.error(`[platform-cron] status check failed for ${order.order_id}:`, (e as AzamPayError).message);
        totalErrors++;
      }
    }

    // If we got fewer than 50, no more orders to process
    if (pendingOrders.length < 50) break;
  }

  return NextResponse.json({
    scanned: totalScanned,
    settled: totalSettled,
    failed: totalFailed,
    still_pending: totalPending,
    errors: totalErrors,
  });
}
