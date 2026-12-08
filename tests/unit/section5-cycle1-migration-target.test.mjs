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

const PROD = "postgres://u:p@ep-prod-abc123.us-east-2.aws.neon.tech/school";
const LOCAL = "postgres://postgres@127.0.0.1:55432/sec4d";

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
