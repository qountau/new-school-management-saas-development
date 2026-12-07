import { NextRequest, NextResponse } from "next/server";
import {logWorkerFailure} from "@/lib/worker-error";
import {recordJobRun} from "@/lib/ops/job-run";
import { bearerMatches } from "@/lib/payments/bearer";
import { asPlatformAdmin } from "@/lib/cron/platform-admin";
import {authorizeCron} from "@/lib/cron/auth";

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
  const auth = authorizeCron(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  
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