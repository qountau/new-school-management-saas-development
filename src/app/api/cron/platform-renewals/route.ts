import { NextRequest, NextResponse } from "next/server";
import {logWorkerFailure} from "@/lib/worker-error";
import { bearerMatches } from "@/lib/payments/bearer";
import { asPlatformAdmin } from "@/lib/cron/platform-admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/** Daily SaaS renewal invoicing; each school renews in ITS persisted billing cycle (monthly/quarterly/annual). */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  if (!bearerMatches(req.headers.get("authorization"), secret)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  
  try {
    const r = await asPlatformAdmin((c) => 
      c.query<{ r: unknown }>("select public.run_subscription_renewals() as r")
    );
    return NextResponse.json(r.rows[0]?.r ?? {});
  } catch (e) {
    logWorkerFailure("platform-renewals",e);
    return NextResponse.json({ error: "Renewal run failed" }, { status: 500 });
  }
}