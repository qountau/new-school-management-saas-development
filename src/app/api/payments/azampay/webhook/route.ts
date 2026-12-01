import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/**
 * AzamPay webhook/callback endpoint.
 *
 * CURRENT STATUS: AzamPay MNO checkout does NOT support callback URLs.
 * Payment verification is done by polling the transaction status API.
 *
 * This route is reserved for future use when AzamPay adds callback support
 * (e.g., for hosted checkout / PostCheckout). When that happens, the
 * verification logic in lib/payments/webhook.ts will process the callback.
 *
 * For now, respond 200 to any POST so that if AzamPay ever sends callbacks,
 * we acknowledge them gracefully.
 */
export async function POST(req: NextRequest) {
  // Log that we received something (for debugging when callbacks are enabled)
  try {
    const body = await req.text();
    console.log("[payments] azampay webhook received (not yet implemented):", body.slice(0, 200));
  } catch {
    // ignore
  }
  return NextResponse.json({ result: "OK", message: "Received" }, { status: 200 });
}
