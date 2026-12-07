import { NextRequest, NextResponse } from "next/server";
import {logWorkerFailure} from "@/lib/worker-error";
import {recordJobRun} from "@/lib/ops/job-run";
import { bearerMatches } from "@/lib/payments/bearer";
import { dispatchSmsOutbox, smsDispatchConfigured } from "@/lib/sms/dispatch";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * SMS outbox dispatcher. Vercel Cron sends "Authorization: Bearer $CRON_SECRET"; anything else is refused.
 * Requires SMS_DISPATCH_ENABLED=on and Beem credentials in the environment. Without them it marks nothing
 * queued as processing and answers 503.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  if (!bearerMatches(req.headers.get("authorization"), secret)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!smsDispatchConfigured()) return NextResponse.json({ error: "SMS dispatch is not configured" }, { status: 503 });
  try {
    return NextResponse.json(await recordJobRun("sms", dispatchSmsOutbox, (r) => `scanned=${r.scanned} accepted=${r.accepted} failed=${r.failed} ambiguous=${r.ambiguous}`));
  } catch (e) {
    logWorkerFailure("sms-dispatch",e);
    return NextResponse.json({ error: "SMS dispatch failed" }, { status: 500 });
  }
}
