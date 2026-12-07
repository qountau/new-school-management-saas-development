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
    const tally = (r.rows[0]?.r ?? {}) as { schools?: number; penalties_applied?: number; failed?: number };
    const failed = typeof tally.failed === "number" ? tally.failed : 0;

    // FINDING S5-15: `run_late_fees_all()` contains each school's failure on purpose (S2-022: one
    // school's constraint violation must not stop every later school from being charged) and
    // reports the count in `failed`. This route ignored it and answered 200, so a sweep that
    // charged some schools and silently skipped others looked identical to a clean run to the
    // scheduler. The containment stays; the honesty is restored.
    //
    // 207 rather than 500: the sweep DID run and some schools WERE charged. A 5xx would tell the
    // scheduler the whole job failed and invite a retry, which is wrong for the schools that
    // already have their penalty. Vercel records any non-2xx as a failed invocation, so the
    // failure is visible either way, and the body carries the count.
    if (failed > 0) {
      console.error("[late-fees] sweep completed with failures", {
        category: "worker-partial-failure",
        failed_schools: failed,
        succeeded_schools: tally.schools ?? null,
      });
      return NextResponse.json({ ...tally, partial: true }, { status: 207 });
    }
    return NextResponse.json(tally);
  } catch (e) {
    logWorkerFailure("late-fees",e);
    return NextResponse.json({ error: "Late-fee run failed" }, { status: 500 });
  }
}