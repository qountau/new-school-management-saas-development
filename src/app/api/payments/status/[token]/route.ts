import { NextResponse } from "next/server";
import { publicOrderStatus } from "@/dal/payments";

export const dynamic = "force-dynamic";

/**
 * Public status poll for the /pay/<token> page. The random token in the URL
 * is the only capability; the answer exposes nothing beyond status and the
 * hosted-checkout link.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const status = await publicOrderStatus(token);
  if (!status) return new NextResponse("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  return NextResponse.json(status, { headers: { "Cache-Control": "no-store" } });
}
