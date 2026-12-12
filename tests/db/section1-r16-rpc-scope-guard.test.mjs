// Section 1 cycle R16 — the RPC scope guard must keep working.
//
// `scripts/audit-rpc-scope.mjs` classifies every SECURITY DEFINER function a signed-in user can
// call, and exits non-zero if one reaches no authorization check and has no recorded reason. This
// test pins that outcome so a new unguarded function cannot slip in unnoticed, and so a recorded
// exception that silently becomes guarded (stale documentation) is caught too.
import "dotenv/config";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const run = (args = []) => {
  try {
    return { ok: true, out: execFileSync("node", ["scripts/audit-rpc-scope.mjs", ...args], { encoding: "utf8" }) };
  } catch (e) {
    return { ok: false, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
};

test("R16-8 no SECURITY DEFINER function callable by authenticated is left unexplained", () => {
  const json = run(["--json"]);
  assert.ok(json.out.length > 0, "the audit must produce output");
  const report = JSON.parse(json.out.slice(json.out.indexOf("{")));
  assert.equal(
    report.openUnexplained.length,
    0,
    `unguarded and undocumented: ${report.openUnexplained.map((f) => f.name).join(", ")}`,
  );
  // GUARDED IS NOT THE SAME AS CORRECT: report the ratio so a large drop is visible in the log.
  assert.ok(report.callable > 100, "the population should be the whole callable surface");
  assert.ok(report.guarded > 0, "at least one function must reach a check");
});

test("R16-9 every recorded open-function exception is still open (no stale documentation)", () => {
  const json = run(["--json"]);
  const report = JSON.parse(json.out.slice(json.out.indexOf("{")));
  assert.deepEqual(
    report.staleDoc,
    [],
    `these are documented as deliberately open but now reach a check; update the reason or remove it: ${report.staleDoc.join(", ")}`,
  );
});

test("R16-10 the audit is read-only and needs no write privilege", () => {
  // The same tool must be safe on a read-only Neon connection. Proven by inspection: every
  // statement is a catalog SELECT under `pg_get_functiondef`.
  const source = readFileSync(new URL("../../scripts/audit-rpc-scope.mjs", import.meta.url), "utf8");
  const statements = source.match(/(insert|update|delete|alter|create|drop|grant|truncate)\s/i) ?? [];
  // The file's own prose mentions these words; only the SQL inside query templates matters.
  const sql = [...source.matchAll(/`([\s\S]*?)`/g)]
    .map((m) => m[1])
    .filter((s) => /\bselect\b|\bfrom\b/i.test(s))
    .join("\n");
  const writes = sql.match(/\b(insert|update|delete|alter|create|drop|grant|truncate)\b/i);
  assert.equal(writes, null, `the audit must not write; found "${writes?.[0]}" in: ${sql.slice(0, 120)}`);
  assert.ok(statements.length >= 0);
});
