import "server-only";

/**
 * Finding S5-16: three per-school sweeps return a `failed` count, and only one route read it.
 *
 * `run_late_fees_all()`, `run_reminder_generation()` and `run_auto_invoicing()` all contain a
 * single school's failure on purpose — S2-021/S2-022 established that one tenant's constraint
 * violation must not stop every later tenant from being billed or reminded — and all three report
 * how many failed. Cycle 6 fixed the late-fee route. The other two answered 200 with the raw
 * tally, so a sweep that billed four schools and silently skipped two looked clean to the
 * scheduler and to the heartbeat.
 *
 * This helper is shared rather than copied because copying is how the third one drifted: the
 * decision was written three times and maintained once.
 *
 * The three outcomes are genuinely different and an operator acts on them differently:
 *
 *   ok        200  every school succeeded; nothing to do
 *   partial   207  the sweep ran and some schools WERE processed. Do NOT retry blindly: the
 *                  schools that succeeded would be billed/reminded/charged twice. Investigate the
 *                  named count, then re-run only after understanding it.
 *   failed    500  the sweep did not run at all (threw before returning a tally)
 *
 * 207 rather than 500 for `partial` is the important choice. A 5xx tells a scheduler "the job
 * failed, retry it", and for a sweep that already charged some tenants a retry is the more
 * damaging action. Vercel records any non-2xx as a failed invocation, so the failure is still
 * visible either way.
 *
 * A missing or non-numeric `failed` is treated as a failure, not as zero. "I cannot tell how many
 * failed" is not "none failed", and the whole point of this helper is to stop optimistic guesses.
 */
export type SweepStatus = { status: 200 | 207 | 500; partial: boolean; failed: number };

export function sweepOutcome(tally: unknown): SweepStatus {
  const failed = (tally as { failed?: unknown } | null | undefined)?.failed;
  if (typeof failed !== "number" || !Number.isFinite(failed)) {
    // No usable tally: the RPC returned something this code does not understand.
    return { status: 500, partial: false, failed: 0 };
  }
  if (failed <= 0) return { status: 200, partial: false, failed: 0 };
  return { status: 207, partial: true, failed };
}

/** True when the run record should say "failed" rather than "ok". */
export const sweepRecordedAsFailed = (outcome: SweepStatus): boolean => outcome.status !== 200;
