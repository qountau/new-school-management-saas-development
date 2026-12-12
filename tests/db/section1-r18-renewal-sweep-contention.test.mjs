// Section 1 — the renewal sweep's contention path must be distinguishable from "nothing to do".
//
// A red hosted run on 4183ad3 failed P1-6 with `renewals_created >= 1` receiving false. The product
// was right and the test was fragile: `run_subscription_renewals()` returns
// `{skipped:1, renewals_created:0, reason:"another renewal run is in progress"}` whenever ANY other
// caller holds advisory lock 727002 for the duration of its transaction. Two suites that call the
// sweep can therefore overlap — the harness runs test FILES in parallel — and the one that expected
// work to be done gets a skip instead.
//
// Reproduced deliberately here by holding 727002 from a second connection, so the failure does not
// depend on timing: it is deterministic, and it documents exactly what contention looks like.
//
// The product behaviour is deliberately NOT changed. Returning immediately with `skipped` is the
// documented contract (migration 20261203000089) and is what stops two workers double-charging.
// What changes is the tests: a caller that wants to renew must not accept a skip as its answer.
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const url = process.env.DATABASE_URL;
const root = new pg.Client({ connectionString: url });
const holder = new pg.Client({ connectionString: url });
const caller = new pg.Client({ connectionString: url });
let platformUserId;

const SWEEP_LOCK = 727002;

before(async () => {
  await Promise.all([root.connect(), holder.connect(), caller.connect()]);
  const u = await root.query("select user_id from public.platform_admins limit 1");
  assert.ok(u.rows[0], "a platform admin is required to call the sweep");
  platformUserId = u.rows[0].user_id;
});

after(async () => {
  await holder.query("select pg_advisory_unlock($1)", [SWEEP_LOCK]).catch(() => {});
  await Promise.all([root.end(), holder.end(), caller.end()]);
});

/** Calls the sweep as a platform admin, in its own transaction, and returns the jsonb result. */
async function sweepAsPlatform() {
  await caller.query("begin");
  try {
    await caller.query("set local role authenticated");
    await caller.query("select set_config('request.jwt.claim.sub',$1,true)", [platformUserId]);
    return (await caller.query("select public.run_subscription_renewals() r")).rows[0].r;
  } finally {
    await caller.query("rollback");
    await caller.query("reset role").catch(() => {});
  }
}

test("S1-R18-1 a contended sweep reports a skip, and says why", async () => {
  await holder.query("select pg_advisory_lock($1)", [SWEEP_LOCK]);
  const r = await sweepAsPlatform();

  assert.equal(r.renewals_created, 0, "a contended run must create nothing");
  assert.equal(r.skipped, 1, "it must say it skipped rather than pretending it looked and found nothing");
  assert.equal(r.failed, 0, "skipping is not a failure");
  assert.match(String(r.reason), /another renewal run is in progress/i, "and it must name the reason");

  await holder.query("select pg_advisory_unlock($1)", [SWEEP_LOCK]);
});

test("S1-R18-2 a skip and a genuine no-op are shaped differently, so a caller can tell them apart", async () => {
  // This is the property the failing test needed and did not have. Both cases create no renewal, but
  // only one of them means "that is your answer"; the other means "ask again in a moment".
  await holder.query("select pg_advisory_lock($1)", [SWEEP_LOCK]);
  const skipped = await sweepAsPlatform();
  await holder.query("select pg_advisory_unlock($1)", [SWEEP_LOCK]);

  const noop = await sweepAsPlatform();

  assert.equal(skipped.renewals_created, 0);
  assert.equal(skipped.skipped, 1);
  assert.equal(noop.skipped, 0, "an uncontended run that finds nothing is not a skip");
  assert.notEqual(
    skipped.reason ?? null,
    noop.reason ?? null,
    "the two outcomes must be distinguishable; otherwise a caller cannot know whether to retry",
  );
});

test("S1-R18-3 the lock is released when the run ends, so a later run is not blocked forever", async () => {
  // The reason a test may legitimately look like a no-op: an earlier run left nothing to do. A lock
  // that survived its transaction would turn every later run into a skip instead.
  await holder.query("select pg_advisory_lock($1)", [SWEEP_LOCK]);
  await holder.query("select pg_advisory_unlock($1)", [SWEEP_LOCK]);
  const r = await sweepAsPlatform();
  assert.equal(r.skipped, 0, "the lock must be free once released");
});
