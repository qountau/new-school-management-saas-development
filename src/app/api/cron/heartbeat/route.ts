import { NextResponse } from "next/server";
import { pool } from "@/db";
import { latestRuns, isStale, type JobExpectation } from "@/lib/ops/latest-runs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Finding C15-04: the liveness question for scheduled work, answered from the run tables.
 *
 * Deliberately UNAUTHENTICATED and deliberately narrow. A monitor that has to present CRON_SECRET
 * in order to ask "when did retention last run?" is a monitor that holds the capability to run
 * retention, and a monitor with the purge secret is a bigger target than the purge itself. So the
 * answer here is only: for each known job, when it last finished and whether that is overdue.
 * Nothing about tenants, hosts, roles or configuration is reachable from this response, and every
 * query runs in a read-only transaction — a duplicate or hostile caller can learn freshness and
 * nothing else.
 *
 * This route being up proves the APPLICATION is up. It cannot prove the SCHEDULER is calling it;
 * that is the monitor's job, and the expectation table below is what the monitor compares
 * against. See docs/operations/SCHEDULED-JOBS.md.
 */
export const JOBS: Record<string, JobExpectation> = {
  // Live purge + cleanup, driven by /api/cron/dispatch once a day at 04:00 UTC.
  retention: { interval_hours: 24, grace_hours: 6 },
  "r2-cleanup": { interval_hours: 24, grace_hours: 6 },
  // Daily at 02:00 UTC.
  invoices: { interval_hours: 24, grace_hours: 6 },
};

export async function GET() {
  const jobs = Object.keys(JOBS);
  let facts;
  try {
    const client = await pool.connect();
    try {
      facts = await latestRuns(client, jobs);
    } finally {
      client.release();
    }
  } catch {
    // The heartbeat reports its own inability to read; it never explains why (no host, no role,
    // no error text — those are the details an unauthenticated caller must not receive).
    return NextResponse.json(
      { status: "unknown", jobs: {} },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  const report = jobs.map((job) => {
    const f = facts[job];
    return {
      job,
      last_run_at: f?.last_run_at ?? null,
      last_status: f?.last_status ?? null,
      age_hours: f?.age_hours ?? null,
      expected_interval_hours: JOBS[job].interval_hours,
      stale: isStale(f, JOBS[job]),
    };
  });

  // "ok" means every job has run inside its window. A job that has never run is stale, not fresh.
  const stale = report.filter((r) => r.stale);
  return NextResponse.json(
    { status: stale.length === 0 ? "ok" : "stale", stale_jobs: stale.map((r) => r.job), jobs: report },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}
