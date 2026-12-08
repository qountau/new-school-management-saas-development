/**
 * Section 5, cycle 1 - finding S5-C1-03 (Medium): the migration escape hatch was not narrow.
 *
 * MEASURED before the fix, with the real runner:
 *
 *   DATABASE_URL_UNPOOLED=postgres://u:p@ep-prod-abc123.us-east-2.aws.neon.tech/school \
 *   MIGRATION_ALLOW_UNVERIFIED_TARGET=1 node scripts/migrate.mjs
 *   -> "Connection terminated unexpectedly"   (it was talking to the production host)
 *
 * The same command without the flag correctly refused. So the only thing standing between a
 * stale `=1` in a CI environment and 149 migrations against production was that the operator had
 * remembered to unset a boolean. The flag exists so a disposable LOCAL database stays
 * frictionless; it now says exactly that and refuses anything else.
 *
 * Driven by executing the runner, not by reading it: each case spawns the real script with a
 * chosen environment and judges the exit code and the message.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { test } from "node:test";

/** Run the real migration entry point. Returns { status, output }. */
function migrate(env) {
  const r = spawnSync(process.execPath, ["scripts/migrate.mjs"], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: r.status, output: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/**
 * Is anything listening on the local test port? Asked with a TCP connect rather than by
 * importing the runner, so the answer does not depend on the code under test.
 */
function localDatabaseAvailable() {
  // An async connect, because the refusing case is reported asynchronously: this probe used to be
  // wrapped in try/catch around a synchronous call, so it returned true even with nothing
  // listening and the skip branch never ran (MEASURED: port 55499 refused, probe still said yes).
  //
  // MIGRATION_TARGET_PROBE_PORT lets the "nothing is listening" path be exercised on a machine
  // that DOES have a database.
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port: Number(process.env.MIGRATION_TARGET_PROBE_PORT ?? 55432) });
    const done = (value) => { socket.destroy(); resolve(value); };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    setTimeout(() => done(false), 2_000).unref();
  });
}

// Resolved once, before the tests are declared: node:test evaluates the options object when the
// test is registered, so an unsettled promise would silently mean "do not skip".
const HAS_LOCAL_DB = await localDatabaseAvailable();

const PROD = "postgres://u:p@ep-prod-abc123.us-east-2.aws.neon.tech/school";
// Overridable so the no-database path can be exercised on a machine that has a database. Both
// the probe and the runner must see the same target, otherwise the simulation is not faithful.
const LOCAL = `postgres://postgres@127.0.0.1:${process.env.MIGRATION_TARGET_PROBE_PORT ?? 55432}/sec4d`;

test("S5C1-03 the acknowledgement alone does not admit a remote database", () => {
  const r = migrate({
    DATABASE_URL_UNPOOLED: PROD,
    MIGRATION_ALLOW_UNVERIFIED_TARGET: "1",
    DATABASE_TARGET_FINGERPRINT: "",
  });
  assert.equal(r.status, 1, "a remote target was accepted on the acknowledgement alone");
  assert.match(r.output, /only applies to a local database/);
  assert.match(r.output, /Nothing was applied/);
});

test("S5C1-03 a remote Neon host is never named in the refusal", () => {
  // The refusal ends up in CI logs; the endpoint is infrastructure, not a diagnostic.
  const r = migrate({ DATABASE_URL_UNPOOLED: PROD, MIGRATION_ALLOW_UNVERIFIED_TARGET: "1", DATABASE_TARGET_FINGERPRINT: "" });
  assert.ok(!r.output.includes("neon.tech"), "the refusal printed the host");
  assert.ok(!r.output.includes("ep-prod-abc123"), "the refusal printed the endpoint id");
});

test("S5C1-03 no acknowledgement and no fingerprint is still refused", () => {
  const r = migrate({ DATABASE_URL_UNPOOLED: PROD, MIGRATION_ALLOW_UNVERIFIED_TARGET: "", DATABASE_TARGET_FINGERPRINT: "" });
  assert.equal(r.status, 1);
  assert.match(r.output, /DATABASE_TARGET_FINGERPRINT is not set/);
});

test("S5C1-03 a local database stays frictionless", () => {
  // MEASURED in CI (run 48145222443, Quality): this asserted exit 0 and "migration(s) applied"
  // against 127.0.0.1:55432 — a port that only exists on a developer's machine. On the CI runner
  // there is no server, so the run failed with "ECONNREFUSED" and the gate went red for a reason
  // that had nothing to do with the control it is testing. It passed locally for the worst
  // reason: the fixture was there.
  //
  // The property is about the GATE, not about a database being reachable. A local target is
  // admitted, so the run must get past the three refusals and fail only when it tries to connect.
  const r = migrate({ DATABASE_URL_UNPOOLED: LOCAL, MIGRATION_ALLOW_UNVERIFIED_TARGET: "1", DATABASE_TARGET_FINGERPRINT: "" });
  // Match the runner's exact refusal prefix. NOT /REFUSED/: "connect ECONNREFUSED" contains it,
  // and that is precisely the no-database case this test must let through. (MEASURED: the first
  // version of this fix still failed in CI for that reason alone.)
  assert.doesNotMatch(r.output, /MIGRATIONS REFUSED/, "a disposable local database was refused");
  assert.doesNotMatch(r.output, /only applies to a local database/);
  assert.doesNotMatch(r.output, /does not match DATABASE_TARGET_FINGERPRINT/);
  if (r.status !== 0) {
    // No server: the only acceptable non-zero outcome is the connection itself failing.
    assert.match(
      r.output,
      /ECONNREFUSED|ENOTFOUND|Connection terminated|connect|password authentication|does not exist/i,
      `a local target was admitted but the run failed for another reason: ${r.output}`,
    );
  }
});

test("S5C1-03 a local target that IS reachable applies migrations cleanly", { skip: !HAS_LOCAL_DB && "no database on 127.0.0.1:55432 (this half only runs where one is listening)" }, () => {
  const r = migrate({ DATABASE_URL_UNPOOLED: LOCAL, MIGRATION_ALLOW_UNVERIFIED_TARGET: "1", DATABASE_TARGET_FINGERPRINT: "" });
  assert.equal(r.status, 0, `a disposable local database was refused: ${r.output}`);
  assert.match(r.output, /migration\(s\) applied/);
});

test("S5C1-03 a mismatched fingerprint is refused whatever the acknowledgement says", () => {
  const r = migrate({
    DATABASE_URL_UNPOOLED: PROD,
    MIGRATION_ALLOW_UNVERIFIED_TARGET: "1",
    DATABASE_TARGET_FINGERPRINT: "a".repeat(64),
  });
  assert.equal(r.status, 1);
  assert.match(r.output, /does not match DATABASE_TARGET_FINGERPRINT/);
});

test("S5C1-03 private-range targets are still treated as local (CI service containers)", () => {
  // 172.16/12 and 10/8 are how a CI job reaches its service container; refusing them would
  // push teams to set the fingerprint for scratch databases, which weakens the control.
  for (const host of ["10.0.0.5", "172.20.0.3", "192.168.1.9"]) {
    const r = migrate({
      DATABASE_URL_UNPOOLED: `postgres://postgres@${host}:5432/scratch`,
      MIGRATION_ALLOW_UNVERIFIED_TARGET: "1",
      DATABASE_TARGET_FINGERPRINT: "",
    });
    assert.ok(!/only applies to a local database/.test(r.output), `${host} was treated as remote`);
  }
});
