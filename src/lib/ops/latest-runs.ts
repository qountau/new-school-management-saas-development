import type { PoolClient } from "pg";

/**
 * Finding C15-04. The app can report that a job FAILED; it cannot report that a job never ran —
 * a scheduler that stops has no way to say so, and a request-serving health check cannot observe
 * its own absence. The run tables are the evidence that survives either case, so this module
 * reads them for a monitor that is outside the application.
 *
 * Three rules it must not break:
 *
 *  - READ ONLY, always. The monitor is unauthenticated (it must not hold the worker capability
 *    to ask "when did the purge last run?"), so this code path must not be able to cause work
 *    even if it were called with a hostile duplicate. Every statement runs in `begin read only`
 *    and the role is set transaction-locally, exactly like the workers.
 *  - NO tenant data. The answer is: which job, when it last finished, how it ended, and how many
 *    rows it touched. No school, student, guardian, recipient, host or credential.
 *  - An empty table reads as `null`, never as "now". A job that has never run must look
 *    different from a job that ran a minute ago, or the monitor is blind to a first deployment
 *    that silently failed to schedule.
 */

export type JobFacts = {
  last_run_at: string | null;
  last_status: string | null;
  /** Whole hours since the last finished run; null when the job has never run. */
  age_hours: number | null;
};

export type JobExpectation = {
  /** How often the job is expected to complete, in hours. */
  interval_hours: number;
  /** The store is allowed to answer a little late before it is called stale. */
  grace_hours: number;
};

/**
 * Each job's evidence comes from the table its own worker writes. `max(...)` over the run table is
 * the whole query: nothing is joined to a tenant table, so the row-level visibility that governs
 * `students`/`invoices` does not arise here.
 */
/**
 * One call, one fixed union (`db/migrations/20261204000001_ops_job_heartbeat.sql`). The reader is
 * SECURITY DEFINER and granted to service_role alone because MEASURED the runtime role cannot
 * SELECT the run tables at all (42501), and granting it that would widen the purge role's reach.
 *
 * NOTE — no transaction control here, deliberately. The first version wrapped this in
 * `begin read only … commit`, which is a footgun for any caller that already has a transaction
 * open: PostgreSQL answers `begin` inside a transaction with a warning and then `commit` ends the
 * OUTER transaction, so the helper silently committed its caller's uncommitted work. MEASURED the
 * hard way: a test that had deleted run rows inside its own transaction had that delete committed
 * by this function. A single SELECT is atomic on its own and a `stable` function cannot write, so
 * the read-only guarantee survives without the ability to end someone else's transaction.
 */
const READER = "select job, last_run_at, last_status from public.ops_job_heartbeat()";

export async function latestRuns(client: PoolClient, jobs: string[]): Promise<Record<string, JobFacts>> {
  const wanted = new Set(jobs);
  if (wanted.size === 0) return {};
  const out: Record<string, JobFacts> = {};

  const rows = (
    await client.query<{ job: string; last_run_at: Date | null; last_status: string | null }>(READER)
  ).rows;

  for (const row of rows) {
    if (!wanted.has(row.job)) continue;
    const at = row.last_run_at ? new Date(row.last_run_at) : null;
    out[row.job] = {
      last_run_at: at ? at.toISOString() : null,
      last_status: row.last_status,
      age_hours: at ? Math.floor((Date.now() - at.getTime()) / 3_600_000) : null,
    };
  }

  // A job the reader does not know about is reported as having no evidence, never as current.
  for (const job of wanted) out[job] ??= { last_run_at: null, last_status: null, age_hours: null };
  return out;
}

/** A job is stale only if it has evidence but the evidence is older than its cadence allows. */
export function isStale(facts: JobFacts | undefined, expectation: JobExpectation): boolean {
  if (!facts || facts.age_hours === null) return true;
  return facts.age_hours > expectation.interval_hours + expectation.grace_hours;
}
