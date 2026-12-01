import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/db";
import { bearerMatches } from "@/lib/payments/bearer";
import {
  transactionStatus,
  AzamPayError,
  mapAzamPayStatus,
  extractAmount,
  extractReference,
} from "@/lib/payments/azampay/client";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 64 * 1024;

/**
 * Platform subscription payment webhook.
 *
 * TRUSTED SETTLEMENT BOUNDARY:
 *   1. Authenticates with PLATFORM_WEBHOOK_SECRET (mandatory bearer check).
 *   2. Independently verifies payment via AzamPay status API.
 *   3. Issues a one-time settlement token using the settlement_service role.
 *   4. Calls settle_verified_platform_order(token) using authenticated role.
 *
 * ROLE SEPARATION:
 *   - issue_settlement_token(): runs as settlement_service (dedicated, nologin)
 *   - settle_verified_platform_order(): runs as authenticated (with JWT sub)
 *   - This ensures token issuance is server-only while settlement respects RLS.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.PLATFORM_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json({ result: "FAIL", message: "Webhook not configured" }, { status: 503 });
  }
  if (!bearerMatches(req.headers.get("authorization"), secret)) {
    return NextResponse.json({ result: "FAIL", message: "Unauthorized" }, { status: 401 });
  }

  const contentLength = parseInt(req.headers.get("content-length") ?? "0", 10);
  if (contentLength > MAX_BODY_BYTES) {
    return NextResponse.json({ result: "FAIL", message: "Payload too large" }, { status: 413 });
  }

  let rawText: string;
  try { rawText = await req.text(); } catch {
    return NextResponse.json({ result: "FAIL", message: "Could not read body" }, { status: 400 });
  }
  if (rawText.length > MAX_BODY_BYTES) {
    return NextResponse.json({ result: "FAIL", message: "Payload too large" }, { status: 413 });
  }

  let body: Record<string, unknown>;
  try { body = JSON.parse(rawText) as Record<string, unknown>; } catch {
    return NextResponse.json({ result: "FAIL", message: "Invalid JSON" }, { status: 400 });
  }

  const orderId = (body.merchant_reference ?? body.externalId ?? body.order_id) as string | undefined;
  if (!orderId || !/^sub\d{6}-[0-9a-z]{4,16}$/.test(orderId)) {
    return NextResponse.json({ result: "FAIL", message: "Unknown order reference" }, { status: 400 });
  }

  try {
    const order = (await pool.query<{
      school_id: string; invoice_id: string; amount: string; currency: string;
      status: string; mno_provider: string | null; gateway_transid: string | null;
    }>(
      "select school_id, invoice_id, amount::text, currency, status, mno_provider, gateway_transid from public.platform_checkout_orders where order_id = $1",
      [orderId],
    )).rows[0];

    if (!order) {
      return NextResponse.json({ result: "FAIL", message: "Order not found" }, { status: 404 });
    }
    if (order.status === "paid") {
      return NextResponse.json({ result: "OK", already_settled: true });
    }

    const platformConfig = {
      environment: (process.env.PLATFORM_AZAMPAY_ENVIRONMENT ?? "sandbox") as "sandbox" | "production",
      appName: process.env.PLATFORM_AZAMPAY_APP_NAME?.trim() ?? "",
      clientId: process.env.PLATFORM_AZAMPAY_CLIENT_ID?.trim() ?? "",
      clientSecret: process.env.PLATFORM_AZAMPAY_CLIENT_SECRET?.trim() ?? "",
      apiKey: process.env.PLATFORM_AZAMPAY_API_KEY?.trim() ?? "",
    };

    if (!platformConfig.clientId || !platformConfig.clientSecret || !platformConfig.apiKey) {
      return NextResponse.json({ result: "FAIL", message: "Payment provider not configured" }, { status: 503 });
    }

    // Use gateway_transid for status lookup
    const pgRef = order.gateway_transid || orderId;
    let statusResp;
    try {
      statusResp = await transactionStatus(platformConfig, {
        pgReferenceId: pgRef,
        bankName: order.mno_provider ?? "Azampesa",
      });
    } catch (e) {
      await pool.query(
        "insert into public.platform_checkout_events (order_id, kind, payload, result) values ($1, 'webhook', $2, 'verify-failed')",
        [orderId, JSON.stringify({ error: (e as AzamPayError).message })],
      );
      return NextResponse.json({ result: "FAIL", message: "Verification failed" }, { status: 502 });
    }

    const outcome = mapAzamPayStatus(statusResp.data?.[0]?.status ?? "unknown");
    const amount = extractAmount(statusResp);
    const reference = extractReference(statusResp);
    const transId = statusResp.data?.[0]?.transactionId ?? null;

    await pool.query(
      "insert into public.platform_checkout_events (order_id, kind, payload, result) values ($1, 'webhook', $2, $3)",
      [orderId, JSON.stringify({ rawBody: body, gatewayStatus: statusResp }), outcome],
    );

    if (outcome === "paid" && amount) {
      if (parseFloat(amount) !== parseFloat(order.amount)) {
        await pool.query(
          "insert into public.platform_checkout_events (order_id, kind, payload, result) values ($1, 'error', $2, 'amount-mismatch')",
          [orderId, JSON.stringify({ expected: order.amount, received: amount })],
        );
        return NextResponse.json({ result: "FAIL", message: "Amount mismatch" }, { status: 400 });
      }

      // TRUSTED SETTLEMENT with ROLE SEPARATION
      const client = await pool.connect();
      try {
        await client.query("begin");

        // STEP 1: Issue token as settlement_service (dedicated nologin role)
        // This is the ONLY role that can call issue_settlement_token.
        await client.query("set local role settlement_service");
        const tokenResult = await client.query<{ token: string }>(
          "select public.issue_settlement_token($1, $2, $3, $4, $5, 'platform_subscription') as token",
          [order.school_id, orderId, amount, transId, reference],
        );
        const token = tokenResult.rows[0]?.token;
        if (!token) throw new Error("Failed to issue settlement token");

        // STEP 2: Settle as authenticated with platform admin identity
        // This enables RLS-aware execution of the settlement wrapper.
        const admin = (await client.query<{ user_id: string }>(
          "select user_id from public.platform_admins order by created_at limit 1",
        )).rows[0];
        if (!admin) throw new Error("No platform admin configured");

        const appRole = process.env.DB_APP_ROLE ?? "authenticated";
        await client.query(`set local role ${appRole}`);
        await client.query("select set_config('request.jwt.claim.sub', $1, true)", [admin.user_id]);

        // Settle using the verified token
        const result = await client.query<{ r: unknown }>(
          "select public.settle_verified_platform_order($1) as r",
          [token],
        );

        await client.query("commit");
        return NextResponse.json({ result: "OK", data: result.rows[0]?.r });
      } catch (e) {
        await client.query("rollback").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    }

    if (outcome === "failed") {
      await pool.query(
        "update public.platform_checkout_orders set status = 'failed', closed_at = now(), close_reason = $1 where order_id = $2",
        [statusResp.data?.[0]?.message ?? "gateway-failed", orderId],
      );
      return NextResponse.json({ result: "OK" });
    }

    await pool.query(
      "update public.platform_checkout_orders set last_checked_at = now() where order_id = $1",
      [orderId],
    );
    return NextResponse.json({ result: "OK" });
  } catch (e) {
    console.error("[platform-webhook] unexpected error", (e as Error).message);
    return NextResponse.json({ result: "FAIL", message: "Internal error" }, { status: 500 });
  }
}
