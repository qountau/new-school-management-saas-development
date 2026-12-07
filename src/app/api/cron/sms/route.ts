import { NextRequest, NextResponse } from "next/server";
import {logWorkerFailure} from "@/lib/worker-error";
import {recordJobRun} from "@/lib/ops/job-run";
import { bearerMatches } from "@/lib/payments/bearer";
import { dispatchSmsOutbox, smsDispatchConfigured } from "@/lib/sms/dispatch";
import {authorizeCron} from "@/lib/cron/auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * SMS outbox dispatcher. Vercel Cron sends "Authorization: Bearer $CRON_SECRET"; anything else is refused.
 * Requires SMS_DISPATCH_ENABLED=on and Beem credentials in the environment. Without them it marks nothing
 * queued as processing and answers 503.
 */
export async function GET(req: NextRequest) {
  const auth = authorizeCron(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!smsDispatchConfigured()) return NextResponse.json({ error: "SMS dispatch is not configured" }, { status: 503 });
  try {
    return NextResponse.json(await recordJobRun("sms", dispatchSmsOutbox, (r) => `scanned=${r.scanned} accepted=${r.accepted} failed=${r.failed} ambiguous=${r.ambiguous}`));
  } catch (e) {
    logWorkerFailure("sms-dispatch",e);
    return NextResponse.json({ error: "SMS dispatch failed" }, { status: 500 });
  }
}
