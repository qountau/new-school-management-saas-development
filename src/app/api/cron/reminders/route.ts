import { NextRequest, NextResponse } from "next/server";
import {logWorkerFailure} from "@/lib/worker-error";
import {recordJobRun} from "@/lib/ops/job-run";
import {withWorkerRole} from "@/lib/worker-db";
import { bearerMatches } from "@/lib/payments/bearer";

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
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  if (!bearerMatches(req.headers.get("authorization"), secret)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const r=await recordJobRun("reminders",()=>withWorkerRole("maintenance_service",db=>
      db.query<{r:unknown}>("select public.run_reminder_generation() as r")
    ));
    return NextResponse.json(r.rows[0]?.r ?? {});
  } catch (e) {
    logWorkerFailure("reminders",e);
    return NextResponse.json({ error: "Reminder generation failed" }, { status: 500 });
  }
}