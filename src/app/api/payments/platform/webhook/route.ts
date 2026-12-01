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

/**
 * Maximum request body size: 64 KB.
 * AzamPay webhook payloads are small JSON; anything larger is suspicious.
 */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * Platform subscription payment webhook.
 *
 * SEPARATE from school fee webhooks (/api/payments/azampay/webhook).
 * This endpoint processes callbacks for Shule Desk subscription payments only.
 *
 * A platform subscription payment can NEVER create a student payment,
 * school receipt, student invoice allocation, or school cashbook entry.
 *
 * SECURITY:
 *   - Bearer auth with PLATFORM_WEBHOOK_SECRET is REQUIRED (not optional).
 *   - If the secret is not configured, the endpoint returns 503 (refuses all requests).
 *   - Body size is capped at 64 KB to prevent abuse.
 *   - Settlement is independently verified via AzamPay status API (never trusts the payload).
 */
export async function POST(req: NextRequest) {
  // --- Auth: PLATFORM_WEBHOOK_SECRET is mandatory ---
  const secret = process.env.PLATFORM_WEBHOOK_SECRET;
  if (!secret) {
    // Webhook is not configured — refuse all requests.
    // This prevents an open endpoint from being exploited.
    console.error("[platform-webhook] PLATFORM_WEBHOOK_SECRET is not set; refusing request");
    return NextResponse.json({ result: "FAIL", message: "Webhook not configured" }, { status: 503 });
  }
  if (!bearerMatches(req.headers.get("authorization"), secret)) {
    return NextResponse.json({ result: "FAIL", message: "Unauthorized" }, { status: 401 });
  }

  // --- Body size guard ---
  const contentLength = parseInt(req.headers.get("content-length") ?? "0", 10);
  if (contentLength > MAX_BODY_BYTES) {
    return NextResponse.json({ result: "FAIL", message: "Payload too large" }, { status: 413 });
  }

  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    return NextResponse.json({ result: "FAIL", message: "Could not read body" }, { status: 400 });
  }
  if (rawText.length > MAX_BODY_BYTES) {
    return NextResponse.json({ result: "FAIL", message: "Payload too large" }, { status: 413 });
  }

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ result: "FAIL", message: "Invalid JSON" }, { status: 400 });
  }

  // --- Extract and validate order reference ---
  const orderId = (body.merchant_reference ?? body.externalId ?? body.order_id) as string | undefined;
  if (!orderId || !/^sub\d{6}-[0-9a-z]{4,16}$/.test(orderId)) {
    return NextResponse.json({ result: "FAIL", message: "Unknown order reference" }, { status: 400 });
  }

  try {
    // --- Look up the platform checkout order ---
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

    // Already settled — idempotent ack
    if (order.status === "paid") {
      return NextResponse.json({ result: "OK", already_settled: true });
    }

    // --- Independent verification via AzamPay status API ---
    const platformConfig = {
      environment: (process.env.PLATFORM_AZAMPAY_ENVIRONMENT ?? "sandbox") as "sandbox" | "production",
      appName: process.env.PLATFORM_AZAMPAY_APP_NAME?.trim() ?? "",
      clientId: process.env.PLATFORM_AZAMPAY_CLIENT_ID?.trim() ?? "",
      clientSecret: process.env.PLATFORM_AZAMPAY_CLIENT_SECRET?.trim() ?? "",
      apiKey: process.env.PLATFORM_AZAMPAY_API_KEY?.trim() ?? "",
    };

    if (!platformConfig.clientId || !platformConfig.clientSecret || !platformConfig.apiKey) {
      console.error("[platform-webhook] Platform AzamPay credentials incomplete");
      return NextResponse.json({ result: "FAIL", message: "Payment provider not configured" }, { status: 503 });
    }

    let statusResp;
    try {
      // CRITICAL FIX: Use gateway_transid (AzamPay's transactionId from checkout)
      // as pgReferenceId. Falls back to orderId if not yet stored.
      const pgRef = order.gateway_transid || orderId;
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

    const rawStatus = statusResp.data?.[0]?.status ?? "unknown";
    const outcome = mapAzamPayStatus(rawStatus);
    const amount = extractAmount(statusResp);
    const reference = extractReference(statusResp);
    const transId = statusResp.data?.[0]?.transactionId ?? null;

    // --- Audit log ---
    await pool.query(
      "insert into public.platform_checkout_events (order_id, kind, payload, result) values ($1, 'webhook', $2, $3)",
      [orderId, JSON.stringify({ rawBody: body, gatewayStatus: statusResp }), outcome],
    );

    if (outcome === "paid" && amount) {
      // Amount must match exactly
      if (parseFloat(amount) !== parseFloat(order.amount)) {
        await pool.query(
          "insert into public.platform_checkout_events (order_id, kind, payload, result) values ($1, 'error', $2, 'amount-mismatch')",
          [orderId, JSON.stringify({ expected: order.amount, received: amount })],
        );
        return NextResponse.json({ result: "FAIL", message: "Amount mismatch" }, { status: 400 });
      }

      const result = await pool.query<{ r: unknown }>(
        "select public.sync_platform_checkout($1, 'paid', $2, $3, $4::numeric, null) as r",
        [orderId, reference, transId, amount],
      );
      return NextResponse.json({ result: "OK", data: result.rows[0]?.r });
    }

    if (outcome === "failed") {
      await pool.query(
        "select public.sync_platform_checkout($1, 'failed', $2, $3, null, $4)",
        [orderId, reference, transId, statusResp.data?.[0]?.message ?? null],
      );
      return NextResponse.json({ result: "OK" });
    }

    // Processing/unknown — update status for tracking
    await pool.query(
      "select public.sync_platform_checkout($1, 'processing', $2, $3, null, null)",
      [orderId, reference, transId],
    );
    return NextResponse.json({ result: "OK" });
  } catch (e) {
    console.error("[platform-webhook] unexpected error", (e as Error).message);
    return NextResponse.json({ result: "FAIL", message: "Internal error" }, { status: 500 });
  }
}
