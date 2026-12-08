/**
 * Section 6, cycle 17 — finding S6-25, the run-level half.
 *
 * `npm run test:db` used to start on top of whatever the previous run left. That
 * is mostly invisible: every fixture creates its own school and most clean up.
 * But `school_plan_usage` is a running counter that only ever goes up (deleting
 * pupils in replica mode skips the trigger that would decrement it), and several
 * fixtures reuse FIXED school ids — so a counter left at the `trial` ceiling of
 * 150 made every pupil insert in that file fail with 54000 "Plan capacity limit
 * reached". MEASURED: 9 tests in section6-cycle9, unrelated to anything it tests.
 *
 * This preload runs before any `tests/db/*` file, refuses to run at all unless
 * the target is disposable (the same gate `require-disposable-target.mjs`
 * enforces for migrations), and then removes the residue older runs left:
 * rows whose school no longer exists. It does NOT touch a live school's data.
 *
 * It is per-file, not once per run, and that is deliberate rather than lazy:
 * `tsx --test` runs each test file in its own process, so a preload is re-run
 * for every file. It is cheap (one transaction over an indexed existence check,
 * and it prints nothing when there is nothing to clean) but it is NOT a single
 * global reset — measured: 7 of ~70 files reported a sweep in the run that
 * introduced this. The per-file guarantee is what matters anyway: a file cannot
 * start on top of a school id another file used, because the orphan rows are
 * gone before it runs.
 *
 * Switching this on was measured, not assumed: the first clean run after it went
 * in came back 825/825 from a database that had accumulated 2,750 schools.
 */
import pg from "pg";
import { assertDisposableTarget } from "./require-disposable-target.mjs";
import { sweepOrphans } from "./fixture-sweep.mjs";

const ON = process.env.TEST_DB_RESET_FIXTURES !== "0";

if (ON) {
  const verdict = assertDisposableTarget();
  if (!verdict.ok) {
    // Same posture as the migration guard: fail closed rather than sweep anything
    // whose target has not been proven disposable.
    console.error(`[test:db] refusing to sweep leftovers: ${verdict.code} (${verdict.family})`);
    process.exit(1);
  }
  if (process.env.DATABASE_URL) {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    try {
      await client.connect();
      await client.query("begin");
      await client.query("set local session_replication_role = replica");
      const removed = await sweepOrphans(client);
      await client.query("commit");
      // Only report when it did something: a normal run has nothing to clean and
      // should stay quiet, so a surprising number stands out in the log.
      if (removed > 0) console.log(`[test:db] swept ${removed} orphaned fixture row(s) left by earlier runs`);
    } catch (e) {
      console.error(`[test:db] could not sweep leftovers (continuing): ${String(e.message).slice(0, 160)}`);
    } finally {
      await client.end().catch(() => {});
    }
  }
}
