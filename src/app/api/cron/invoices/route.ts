import { NextRequest, NextResponse } from "next/server";
import { withUser } from "@/lib/db";
import { bearerMatches } from "@/lib/payments/bearer";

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
const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000000";

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  if (!bearerMatches(req.headers.get("authorization"), secret)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const r = await withUser(SYSTEM_USER_ID, (db) =>
      db.query<{ r: unknown }>("select public.run_auto_invoicing_tracked() as r")
    );
    return NextResponse.json(r.rows[0]?.r ?? {});
  } catch (e) {
    console.error("[cron] invoicing failed", (e as { code?: string; message?: string }));
    return NextResponse.json({ error: "Invoicing run failed" }, { status: 500 });
  }
}