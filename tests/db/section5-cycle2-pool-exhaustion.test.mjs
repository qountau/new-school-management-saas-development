/**
 * Section 5, cycle 2 — check C: what a connection-exhausted pool and a stale transaction do.
 *
 * `pg.Pool` has a behaviour that surprises people: once `max` connections are checked out, the
 * NEXT `connect()` does not fail — it QUEUES, and only rejects when `connectionTimeoutMillis`
 * expires. So the failure a request sees under exhaustion is a slow 10 s wait followed by an
 * error, not an immediate one. That is a deliberate trade (a burst should wait, not 500 instantly)
 * and this suite measures it so the shape is known rather than assumed.
 *
 * It also measures the two properties that would turn exhaustion into corruption:
 *   - `idle_in_transaction_session_timeout` actually reaps a connection that is holding a
 *     transaction open, which is what leaks a pool when a code path forgets to release;
 *   - a released connection is clean, so a poisoned one cannot poison the next borrower.
 *
 * Everything runs against a private pool with small limits, so this never touches the shared
 * pool the rest of the gate uses.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";

const url = process.env.DATABASE_URL;
const HAS_DB = Boolean(url);
const pools = [];

before(() => {
  assert.ok(HAS_DB || true);
});

after(async () => {
  for (const p of pools) await p.end().catch(() => undefined);
});

const pool = (opts) => {
  const p = new pg.Pool({ connectionString: url, ...opts });
  pools.push(p);
  return p;
};

const skip = HAS_DB ? false : "no DATABASE_URL — run with the database harness";

test("S5C2-25 an exhausted pool queues, then rejects at the configured timeout", { skip }, async () => {
  const p = pool({ max: 1, connectionTimeoutMillis: 750 });
  const held = await p.connect();
  const started = Date.now();
  const err = await p.connect().then(() => null).catch((e) => e);
  const elapsed = Date.now() - started;
  held.release();

  assert.ok(err, "a pool at its limit handed out a second connection");
  assert.ok(elapsed >= 600 && elapsed < 5_000,
    `exhaustion surfaced after ${elapsed} ms; the timeout is not the thing bounding it`);
});

test("S5C2-26 a released slot is reusable immediately", { skip }, async () => {
  const p = pool({ max: 1, connectionTimeoutMillis: 750 });
  const first = await p.connect();
  first.release();
  const second = await p.connect();
  assert.equal((await second.query("select 1 as one")).rows[0].one, 1);
  second.release();
});

test("S5C2-27 idle_in_transaction_session_timeout reaps a forgotten transaction", { skip }, async () => {
  // A code path that opens a transaction and forgets to commit holds its pool slot AND its locks
  // forever. The server-side timeout is what turns that into a recovered slot.
  const p = pool({
    max: 1,
    idle_in_transaction_session_timeout: 500,
    connectionTimeoutMillis: 5_000,
  });
  const forgotten = await p.connect();
  // MEASURED: the server ends the session and the client is told through an asynchronous
  // `error` event ("terminating connection due to idle-in-transaction timeout"), so the signal is
  // an event, not a rejected query. Listening for it is what a pool must do; `pg` does.
  const terminated = new Promise((resolve) => {
    forgotten.once("error", (e) => resolve(e.message));
  });
  await forgotten.query("begin");
  await forgotten.query("select 1");

  const message = await Promise.race([
    terminated,
    new Promise((r) => setTimeout(() => r(null), 5_000)),
  ]);
  assert.ok(message && /idle-in-transaction timeout/i.test(message),
    `a session left idle in a transaction was not reaped (saw: ${message})`);
  forgotten.release(true);

  // ...and the pool can serve again afterwards.
  const fresh = await p.connect();
  assert.equal((await fresh.query("select 1 as one")).rows[0].one, 1);
  fresh.release();
});

test("S5C2-28 a statement timeout aborts only the statement, and the connection stays usable", { skip }, async () => {
  const p = pool({ max: 1, statement_timeout: 300 });
  const c = await p.connect();
  const err = await c.query("select pg_sleep(2)").then(() => null).catch((e) => e);
  assert.ok(err, "pg_sleep(2) was not bounded by the 300 ms statement timeout");
  assert.equal(err.code, "57014", `expected statement_timeout (57014), got ${err.code}`);
  // The connection is not corrupted; the next statement works.
  assert.equal((await c.query("select 1 as one")).rows[0].one, 1);
  c.release();
});

test("S5C2-29 an aborted transaction leaves no identity or settings behind", { skip }, async () => {
  const p = pool({ max: 1 });
  const c = await p.connect();
  try {
    await c.query("begin");
    await c.query("set local role maintenance_service");
    await c.query("select set_config('application_name','poisoned',true)");
    throw new Error("simulated failure");
  } catch {
    await c.query("rollback");
  }
  const who = (await c.query("select current_user, current_setting('application_name') as app")).rows[0];
  c.release();
  assert.equal(who.current_user, new URL(url).username, "the transaction's role survived the rollback");
  assert.notEqual(who.app, "poisoned", "a session-level setting survived the rollback");
});
