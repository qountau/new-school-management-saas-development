import { NextRequest, NextResponse } from "next/server";
import {logWorkerFailure} from "@/lib/worker-error";
import {recordJobRun} from "@/lib/ops/job-run";
import { bearerMatches } from "@/lib/payments/bearer";
import { asPlatformAdmin } from "@/lib/cron/platform-admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Daily late-fee run for every school with active late_fee_rules.
 *
 * Safe to run repeatedly and concurrently: each (invoice, rule, penalty period) is
 * claimed in late_fee_applications under a UNIQUE key before the penalty is
 * written, so weekly/monthly rules cannot stack on successive days and
 * overlapping executions cannot double-apply.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  if (!bearerMatches(req.headers.get("authorization"), secret)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  
  try {
    // 🟢 Uses secure platform admin role switch
    const r = await recordJobRun("late-fees", () =>
      asPlatformAdmin((c) => c.query<{ r: unknown }>("select public.run_late_fees_all() as r")),
    );
    return NextResponse.json(r.rows[0]?.r ?? {});
  } catch (e) {
    logWorkerFailure("late-fees",e);
    return NextResponse.json({ error: "Late-fee run failed" }, { status: 500 });
  }
}