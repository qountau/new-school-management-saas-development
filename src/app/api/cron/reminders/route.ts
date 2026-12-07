import { NextRequest, NextResponse } from "next/server";
import {logWorkerFailure} from "@/lib/worker-error";
import {recordJobRun} from "@/lib/ops/job-run";
import {sweepOutcome, sweepRecordedAsFailed} from "@/lib/ops/sweep-outcome";
import {withWorkerRole} from "@/lib/worker-db";
import { bearerMatches } from "@/lib/payments/bearer";
import {authorizeCron} from "@/lib/cron/auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Daily reminder generation. Runs after the invoice cron.
 *
 * Schedule: 02:30 UTC (05:30 EAT) daily — 30 minutes after the invoice cron
 * to ensure invoices are generated before reminders fire.
 *
 * Vercel Cron sends "Authorization: Bearer $CRON_SECRET"; anything else is refused.
 *
 * What it does:
 *   1. Iterates active reminder stages across all schools
 *   2. For each stage, finds invoices where due_on + offset_days = today
 *   3. Re-checks authoritative balance before sending
 *   4. Deduplicates by school + invoice + stage + date
 *   5. Queues SMS via message_outbox (picked up by SMS dispatch cron)
 *   6. Logs all actions in reminder_log
 */
export async function GET(req: NextRequest) {
  const auth = authorizeCron(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  try {
    const r=await recordJobRun("reminders",
      ()=>withWorkerRole("maintenance_service",db=>
        db.query<{r:unknown}>("select public.run_reminder_generation() as r")
      ),
      undefined,
      (res) => sweepRecordedAsFailed(sweepOutcome(res.rows[0]?.r ?? {})) ? "failed" : "ok",
    );
    // S5-16: the RPC contains per-school failures and reports how many. Ignoring that made a
    // partly-failed sweep indistinguishable from a clean one to the scheduler.
    const tally = (r.rows[0]?.r ?? {}) as Record<string, unknown>;
    const outcome = sweepOutcome(tally);
    if (outcome.partial) {
      console.error("[reminders] sweep completed with failures", {
        category: "worker-partial-failure",
        failed_stages: outcome.failed,
      });
    }
    return NextResponse.json({ ...tally, partial: outcome.partial }, { status: outcome.status });
  } catch (e) {
    logWorkerFailure("reminders",e);
    return NextResponse.json({ error: "Reminder generation failed" }, { status: 500 });
  }
}