import { NextRequest, NextResponse } from "next/server";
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

  // MNO checkout currently has no verified callback contract. Do not persist or
  // act on an unverified body and never log provider payloads (they may contain
  // phone numbers or transaction identifiers). Server-side polling remains the
  // only settlement path.
  console.info("[school-webhook] authenticated callback ignored; polling verification is authoritative", {
    bytes: Buffer.byteLength(rawText, "utf8"),
  });
  return NextResponse.json(
    { result: "IGNORED", message: "Callbacks are not enabled; payment status is verified server-side" },
    { status: 202 },
  );
}
