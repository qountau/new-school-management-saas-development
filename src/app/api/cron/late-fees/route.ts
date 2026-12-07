import { NextRequest, NextResponse } from "next/server";
import {logWorkerFailure} from "@/lib/worker-error";
import {recordJobRun} from "@/lib/ops/job-run";
import {sweepOutcome} from "@/lib/ops/sweep-outcome";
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
    const r = await recordJobRun(
      "late-fees",
      () => asPlatformAdmin((c) => c.query<{ r: unknown }>("select public.run_late_fees_all() as r")),
      (res) => {
        const t = (res.rows[0]?.r ?? {}) as { schools?: number; failed?: number };
        return `schools=${t.schools ?? 0} failed=${t.failed ?? 0}`;
      },
      // A sweep that skipped schools is not a clean run; say so in the liveness record too.
      (res) => {
        const t = (res.rows[0]?.r ?? {}) as { failed?: number };
        return typeof t.failed === "number" && t.failed > 0 ? "failed" : "ok";
      },
    );
    const tally = (r.rows[0]?.r ?? {}) as Record<string, unknown>;
    const outcome = sweepOutcome(tally);
    if (outcome.partial) {
      console.error("[late-fees] sweep completed with failures", {
        category: "worker-partial-failure",
        failed_schools: outcome.failed,
      });
    }
    return NextResponse.json({ ...tally, partial: outcome.partial }, { status: outcome.status });
  } catch (e) {
    logWorkerFailure("late-fees",e);
    return NextResponse.json({ error: "Late-fee run failed" }, { status: 500 });
  }
}