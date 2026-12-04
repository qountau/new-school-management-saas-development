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
 *   - Bearer auth with SCHOOL_WEBHOOK_SECRET is REQUIRED.
 *   - There is NO fallback to CRON_SECRET (S2-004): one secret must never
 *     authorise two different trust boundaries.
 *   - If the secret is not configured the endpoint returns 503 (fail closed).
 *   - Body size is capped at 64 KB, measured in BYTES.
 *   - Received payloads are logged (truncated) for future callback integration.
 */
export async function POST(req: NextRequest) {
  // --- Auth: require the dedicated school-webhook secret ---
  // S2-004: no fallback to CRON_SECRET. Sharing one secret between the cron
  // trust boundary and a provider-facing boundary means a leak of either one
  // grants both, and it makes rotation of one impossible without the other.
  const secret = process.env.SCHOOL_WEBHOOK_SECRET;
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
  // Measure BYTES: `.length` counts UTF-16 code units, so a multi-byte body can
  // pass this check at up to twice the intended cap.
  if (Buffer.byteLength(rawText, "utf8") > MAX_BODY_BYTES) {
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
