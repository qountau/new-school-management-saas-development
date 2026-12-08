/**
 * SABOTAGE — the ops heartbeat reader must not commit its caller's transaction (C15-35).
 *
 * The defect: `latestRuns()` once ran `begin read only … commit`. Inside a caller's open
 * transaction, `commit` ends the CALLER's transaction, silently committing a caller's delete.
 *
 * MEASURED twice over:
 *  - in CI the test failed for the WRONG reason, because it read a table it never seeded and
 *    asserted "the table still has any row at all";
 *  - with the fixture fixed, a fixed sentinel value collided with rows an earlier sabotaged run
 *    had committed, so the test blamed the helper for leftovers it had not caused.
 * The test now tags its own two rows per run, and this harness proves it notices the footgun.
 *
 * Run:  node --import tsx tests/sabotage/heartbeat-reader.sabotage.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const FILE = "src/lib/ops/latest-runs.ts";
const TEST = "tests/db/section5-cycle1-heartbeat.test.mjs";
const ANCHOR =
  "  const rows = (\n    await client.query<{ job: string; last_run_at: Date | null; last_status: string | null }>(READER)\n  ).rows;";
const FOOTGUN =
  "  await client.query('begin read only');\n" + ANCHOR + "\n  await client.query('commit');";

const run = () => {
  const r = spawnSync("npx", ["tsx", "--import", "./tests/db/reset-fixtures.mjs", "--test", TEST], { encoding: "utf8" });
  return r.stdout + r.stderr;
};

let failures = 0;
const say = (ok, msg) => {
  if (!ok) failures += 1;
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${msg}`);
};

const original = readFileSync(FILE, "utf8");
try {
  say(/^# fail 0$/m.test(run()) || /# fail 0/.test(run()), "baseline is green");

  const broken = original.replace(ANCHOR, FOOTGUN);
  if (broken === original) throw new Error("sabotage anchor not found");
  writeFileSync(FILE, broken);

  const out = run();
  const caught = /not ok .*C15-35/.test(out) && /committed its caller/.test(out);
  say(caught, "C15-35 goes red when the reader commits its caller's transaction");
  const line = out.split("\n").find((l) => /committed its caller/.test(l));
  if (line) console.log(`        ${line.trim()}`);
} finally {
  writeFileSync(FILE, original);
  const back = run();
  say(/# fail 0/.test(back), "restored and green again");
}

console.log(`\n${failures ? `${failures} FAILURE(S)` : "reader sabotage caught"}`);
process.exitCode = failures ? 1 : 0;
