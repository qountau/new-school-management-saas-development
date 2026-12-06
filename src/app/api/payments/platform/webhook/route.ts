import { NextRequest, NextResponse } from "next/server";
import { bearerMatches } from "@/lib/payments/bearer";
import { getPlatformOrderByReference } from "@/lib/payments/platform-order-view";
import { platformProviderConfig, reconcilePlatformOrder, type PlatformOrderRef } from "@/lib/payments/platform-settlement";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 64 * 1024;
const ORDER_PATTERN = /^sub\d{6}-[0-9a-z]{4,16}$/;

/**
 * Provider webhook (best-effort accelerator; the reconciliation worker is the
 * source of truth because MNO checkout has no guaranteed callback).
 *
 * The body is used ONLY to find the order id.  Settlement decisions come from
 * the provider's own status API via the shared settlement module; the raw body
 * is never persisted (redaction), only allow-listed provider fields.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.PLATFORM_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ result: "FAIL", message: "Webhook not configured" }, { status: 503 });
  if (!bearerMatches(req.headers.get("authorization"), secret)) {
    return NextResponse.json({ result: "FAIL", message: "Unauthorized" }, { status: 401 });
  }
  if (parseInt(req.headers.get("content-length") ?? "0", 10) > MAX_BODY_BYTES) {
    return NextResponse.json({ result: "FAIL", message: "Payload too large" }, { status: 413 });
  }
  let rawText: string;
  try { rawText = await req.text(); } catch {
    return NextResponse.json({ result: "FAIL", message: "Could not read body" }, { status: 400 });
  }
  // S2-005: measure BYTES, not UTF-16 code units.
  if (Buffer.byteLength(rawText, "utf8") > MAX_BODY_BYTES) return NextResponse.json({ result: "FAIL", message: "Payload too large" }, { status: 413 });

  let body: Record<string, unknown>;
  try { body = JSON.parse(rawText) as Record<string, unknown>; } catch {
    return NextResponse.json({ result: "FAIL", message: "Invalid JSON" }, { status: 400 });
  }
  const orderId = String(body.merchant_reference ?? body.externalId ?? body.order_id ?? "");
  if (!ORDER_PATTERN.test(orderId)) return NextResponse.json({ result: "FAIL", message: "Unknown order reference" }, { status: 400 });
  if (!platformProviderConfig()) return NextResponse.json({ result: "FAIL", message: "Payment provider not configured" }, { status: 503 });

  try {
    // Section 3 F1: no raw-pool table read. The lookup goes through a
    // SECURITY DEFINER function granted to the runtime login only, so the webhook
    // works on a correctly provisioned database without the login holding a
    // grant on another school's orders.
    const order = (await getPlatformOrderByReference(orderId)) as (PlatformOrderRef & { status: string }) | null;
    if (!order) return NextResponse.json({ result: "FAIL", message: "Order not found" }, { status: 404 });
    if (order.status === "paid") return NextResponse.json({ result: "OK", already_settled: true });

    const r = await reconcilePlatformOrder(order, "webhook");
    if (r.state === "error") return NextResponse.json({ result: "FAIL", message: "Verification failed" }, { status: 502 });
    // Never echo internal detail to the caller.
    return NextResponse.json({ result: "OK", state: r.state === "needs_review" ? "under_review" : r.state });
  } catch (e) {
    console.error("[platform-webhook] unexpected error", (e as Error).message);
    return NextResponse.json({ result: "FAIL", message: "Internal error" }, { status: 500 });
  }
}
