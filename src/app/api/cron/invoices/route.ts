import { NextRequest, NextResponse } from "next/server";
import {sweepOutcome, sweepRecordedAsFailed} from "@/lib/ops/sweep-outcome";
import {recordJobRun} from "@/lib/ops/job-run";
import {logWorkerFailure} from "@/lib/worker-error";
import {withWorkerRole} from "@/lib/worker-db";
import { bearerMatches } from "@/lib/payments/bearer";
import {authorizeCron} from "@/lib/cron/auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Daily automatic invoicing for every school that has auto_invoicing enabled.
 *
 * Schedule: 02:00 UTC (05:00 EAT) daily — Vercel Hobby plan supports 1x/day.
 *
 * Vercel Cron sends "Authorization: Bearer $CRON_SECRET"; anything else is refused.
 * Safe to run more than once a day: existing invoices are skipped by the
 * unique constraint in generate_invoices_core().
 *
 * Uses run_auto_invoicing_tracked() which logs each run to auto_invoice_runs
 * with duration, counts and failure details.
 */
export async function GET(req: NextRequest) {
  const auth = authorizeCron(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  try {
    const r=await recordJobRun("invoices",
      ()=>withWorkerRole("maintenance_service",db=>
        db.query<{r:unknown}>("select public.run_auto_invoicing_tracked() as r")
      ),
      undefined,
      (res) => sweepRecordedAsFailed(sweepOutcome(res.rows[0]?.r ?? {})) ? "failed" : "ok",
    );
    // S5-16: run_auto_invoicing_tracked() already writes status='failed' into auto_invoice_runs
    // when schools fail, so the heartbeat knew while this route answered 200. Same run, two
    // observers, and the scheduler read the optimistic one.
    const tally = (r.rows[0]?.r ?? {}) as Record<string, unknown>;
    const outcome = sweepOutcome(tally);
    if (outcome.partial) {
      console.error("[invoices] sweep completed with failures", {
        category: "worker-partial-failure",
        failed_schools: outcome.failed,
      });
    }
    return NextResponse.json({ ...tally, partial: outcome.partial }, { status: outcome.status });
  } catch (e) {
    logWorkerFailure("invoices",e);
    return NextResponse.json({ error: "Invoicing run failed" }, { status: 500 });
  }
}