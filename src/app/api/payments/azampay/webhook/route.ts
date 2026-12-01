import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/db";
import { bearerMatches } from "@/lib/payments/bearer";

export const dynamic = "force-dynamic";

/**
 * Maximum request body size: 64 KB.
 */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * School-fee AzamPay webhook/callback endpoint.
 *
 * CURRENT STATUS: AzamPay MNO checkout does NOT support callback URLs.
 * Payment verification is done by polling the transaction status API
 * (see the settle action in finance/payments/online/actions.ts).
 *
 * This route is reserved for future use when AzamPay adds callback support
 * (e.g., for hosted checkout / PostCheckout). When that happens, the
 * verification logic in lib/payments/webhook.ts will process the callback.
 *
 * SECURITY:
 *   - Bearer auth with SCHOOL_WEBHOOK_SECRET is REQUIRED (falls back to
 *     CRON_SECRET if SCHOOL_WEBHOOK_SECRET is not set separately).
 *   - If neither secret is configured, the endpoint returns 503.
 *   - Body size is capped at 64 KB.
 *   - Received payloads are logged (truncated) for future callback integration.
 */
export async function POST(req: NextRequest) {
  // --- Auth: require a shared secret ---
  // Prefer a dedicated SCHOOL_WEBHOOK_SECRET; fall back to CRON_SECRET.
  const secret = process.env.SCHOOL_WEBHOOK_SECRET ?? process.env.CRON_SECRET;
  if (!secret) {
    console.error("[school-webhook] No webhook secret configured; refusing request");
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

  // Log the receipt for future callback integration.
  // Truncate to prevent log bloat; never log credentials or full tokens.
  try {
    const truncated = rawText.slice(0, 500);
    console.log("[school-webhook] received (reserved for future AzamPay callbacks):", truncated);

    // Persist the event for audit trail
    await pool.query(
      `insert into public.gateway_events (school_id, order_id, kind, payload, result)
       select null, 'webhook-receipt', 'school_webhook', $1::jsonb, 'received'
       where exists (select 1 from public.gateway_events limit 1)`,
      [JSON.stringify({ body: truncated, received_at: new Date().toISOString() })],
    ).catch(() => {
      // Best-effort logging; don't fail the response if the audit insert fails
    });
  } catch {
    // ignore logging failures
  }

  return NextResponse.json({ result: "OK", message: "Received" }, { status: 200 });
}
