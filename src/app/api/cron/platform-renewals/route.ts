import { NextRequest, NextResponse } from "next/server";
import {logWorkerFailure} from "@/lib/worker-error";
import {recordJobRun} from "@/lib/ops/job-run";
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
    const r = await recordJobRun("platform-renewals", () => asPlatformAdmin(async (c, asWorker) => {
      // Persist the dunning transition here, with platform authority — tenants can
      // only read their subscription state (check_school_subscription is read-only).
      const lapsed = await c.query<{ n: number }>("select public.mark_lapsed_subscriptions_past_due() as n");
      // S2-013: run_subscription_renewals() is a WORKER contract. It used to be
      // called in the application role, where maintenance_service (the role this
      // route assumes) has no grant — so the sweep raised 42501 on every scheduled
      // run and no school ever renewed. Call it under the worker role, keeping the
      // automation actor's identity claim so is_platform_admin() still holds.
      const renewals = await asWorker("maintenance_service", (db) =>
        db.query<{ r: unknown }>("select public.run_subscription_renewals() as r"),
      );
      return { lapsed: lapsed.rows[0]?.n ?? 0, renewals: renewals.rows[0]?.r ?? {} };
    }));
    return NextResponse.json(r);
  } catch (e) {
    logWorkerFailure("platform-renewals",e);
    return NextResponse.json({ error: "Renewal run failed" }, { status: 500 });
  }
}