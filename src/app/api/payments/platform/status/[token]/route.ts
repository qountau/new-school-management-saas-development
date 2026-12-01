import { NextResponse } from "next/server";
import { getPlatformOrderView, publicOrderJson } from "@/lib/payments/platform-order-view";

export const dynamic = "force-dynamic";

/**
 * GET /api/payments/platform/status/[token]
 *
 * Read-only status for a platform subscription checkout (never calls the provider;
 * reconciliation is the server worker's job).  The random public_token is the
 * only capability.  SEPARATE from the school-fee status endpoint.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const order = await getPlatformOrderView(token);
  if (!order) return new NextResponse("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  return NextResponse.json(publicOrderJson(order), { headers: { "Cache-Control": "no-store" } });
}
