import { NextRequest, NextResponse } from "next/server";
import { bearerMatches } from "@/lib/payments/bearer";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
/**
 * The two dispatched jobs are bounded at 60s each (their own `maxDuration`). This wrapper must
 * outlive the jobs it calls, or a live purge is killed mid-transaction by the platform.
 */
export const maxDuration = 120;

/**
 * Finds C15-01. Vercel's legacy `crons` array invokes a path with GET — only the newer
 * `schedules` shape supports `requestMethod` — so a job whose irreversible branch requires POST
 * could never run its real work from vercel.json. The two destructive jobs must stay POST-only
 * (they were made so deliberately: a cron retry must not repeat an irreversible purge), so the
 * schedule needs a caller that can send a POST. This route is that caller.
 *
 * It is a router with a static table, not a proxy: the target comes from `JOBS`, never from the
 * request, so holding the cron secret buys exactly two jobs and no other route on the
 * deployment. Each job re-authenticates this request itself and keeps its own dry-run default,
 * so a bug here cannot cause a delete that a direct GET could not already cause.
 */
const JOBS = {
  retention: {
    path: "/api/cron/retention",
    // Live, because a dry run is precisely the gap this route exists to close.
    query: "?dry_run=false",
  },
  "r2-cleanup": {
    path: "/api/cron/r2-cleanup",
    query: "?dry_run=false",
  },
} as const satisfies Record<string, { path: `/api/cron/${string}`; query: string }>;

type JobName = keyof typeof JOBS;
const JOB_NAMES = Object.keys(JOBS) as JobName[];

type JobOutcome = {
  job: JobName;
  status: "ok" | "failed" | "timeout";
  http_status: number | null;
  error?: "target_unreachable" | "target_timeout";
};

const asJob = (value: string | null): JobName | null =>
  value !== null && (JOB_NAMES as string[]).includes(value) ? (value as JobName) : null;

/** One job, bounded. Redirects are not followed: a job handler never redirects, and following
 *  one would send the bearer secret to wherever it pointed. */
async function run(job: JobName, base: string, secret: string): Promise<JobOutcome> {
  const target = new URL(JOBS[job].path + JOBS[job].query, base);
  try {
    const res = await fetch(target, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(90_000),
    });
    // Drain the body so the connection is released, but do not forward it: the job's own
    // response shape is its contract, and this route's contract is the outcome table.
    await res.arrayBuffer().catch(() => undefined);
    return { job, status: res.ok ? "ok" : "failed", http_status: res.status };
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    return {
      job,
      status: timedOut ? "timeout" : "failed",
      http_status: null,
      error: timedOut ? "target_timeout" : "target_unreachable",
    };
  }
}

export async function POST(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "Cron unavailable" }, { status: 503 });
  if (!bearerMatches(req.headers.get("authorization"), secret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // `?job=` selects one entry from the table above; no value means both. An unknown name is a
  // client error, not a silent no-op.
  const requested = req.nextUrl.searchParams.get("job");
  if (requested !== null && asJob(requested) === null) {
    return NextResponse.json(
      { error: "Unknown job", allowed: JOB_NAMES },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }
  const selected: JobName[] = requested === null ? JOB_NAMES : [requested as JobName];

  const outcomes: JobOutcome[] = [];
  for (const job of selected) {
    // Sequential on purpose: both jobs run against the same database pool and the same
    // `worker_leases` row space, and running them at once would only contend for the lease.
    outcomes.push(await run(job, req.nextUrl.origin, secret));
  }

  const failed = outcomes.filter((o) => o.status !== "ok");
  return NextResponse.json(
    {
      success: failed.length === 0,
      dispatched: outcomes.length,
      results: outcomes,
    },
    { status: failed.length ? 502 : 200, headers: { "Cache-Control": "no-store" } },
  );
}
