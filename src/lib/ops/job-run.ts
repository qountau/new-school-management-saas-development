import "server-only";
import { pool } from "@/db";

/**
 * Finding S5-11: five scheduled jobs left no queryable evidence they ran, so the heartbeat
 * reported "ok" while they were dead.
 *
 * This wrapper writes the run record in its OWN short connection, never inside the worker's
 * transaction. That is the important part: if it shared the worker's transaction, a failed job
 * would roll its own failure record back with the work, and the heartbeat would show nothing —
 * which is the exact blindness being fixed. A separate transaction also means the "started" row
 * survives a crash mid-run, so the job reads as `running` rather than absent. Absent is
 * indistinguishable from a scheduler that never called us.
 *
 * Failure to record is logged and swallowed. A liveness log that can fail the job it is
 * observing is worse than no log: the purge would abort because a metrics insert lost a race.
 *
 * The run's own access is checked below. No SQL is built from input; the job name is a literal
 * at each call site and is validated by the table's CHECK constraint.
 */
export async function recordJobRun<T>(
  job: string,
  fn: () => Promise<T>,
  summarize?: (result: T) => string | null,
  /**
   * A job that ran and partly failed is not "ok". Without this, a sweep that skipped half its
   * schools recorded a green run and the heartbeat agreed with it (finding S5-15).
   */
  outcomeOf?: (result: T) => "ok" | "failed",
): Promise<T> {
  let id: string | null = null;
  try {
    const client = await pool.connect();
    try {
      const started = await client.query<{ id: string }>("select public.ops_job_run_started($1) as id", [job]);
      id = started.rows[0]?.id ?? null;
    } finally {
      client.release();
    }
  } catch (e) {
    console.error("[ops] could not record job start", {
      job,
      category: e instanceof Error ? e.name : "unknown",
    });
  }

  const finish = async (status: "ok" | "failed", note: string | null) => {
    if (!id) return;
    try {
      const client = await pool.connect();
      try {
        await client.query("select public.ops_job_run_finished($1,$2,$3)", [id, status, note]);
      } finally {
        client.release();
      }
    } catch (e) {
      console.error("[ops] could not record job finish", {
        job,
        category: e instanceof Error ? e.name : "unknown",
      });
    }
  };

  try {
    const result = await fn();
    // Counts only. A note is not a place for a school name or a recipient.
    await finish(outcomeOf ? outcomeOf(result) : "ok", summarize ? summarize(result) : null);
    return result;
  } catch (e) {
    await finish("failed", null);
    throw e;
  }
}
