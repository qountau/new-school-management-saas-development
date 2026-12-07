/**
 * Section 5, cycle 6 — finding S5-15, behavioural half.
 *
 * Drives the REAL late-fees handler with the RPC stubbed at the pool boundary, so the HTTP status
 * and the liveness record are observed rather than pattern-matched. Moved here from the unit
 * suite because importing the route pulls in the pool, which requires DATABASE_URL.
 *
 * The stub is narrow on purpose: it answers exactly the three statements the route makes and
 * passes everything else to the real connection. Nothing here reaches a payment provider.
 */
import "../storage/register.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";


const { after } = await import("node:test");
// The route's pool is process-global; close it so the harness does not wait out idle timeouts.
after(async () => {
  const { pool } = await import("../../src/db/index.ts");
  await pool.end().catch(() => undefined);
});

const drive = async (tally) => {
  const { GET } = await import("../../src/app/api/cron/late-fees/route.ts");
  const { pool } = await import("../../src/db/index.ts");
  const realConnect = pool.connect.bind(pool);
  const recorded = [];
  // The query the route makes, and the run records it writes, both go through the pool.
  pool.connect = async () => {
    const client = await realConnect();
    const realQuery = client.query.bind(client);
    client.query = async (sql, params) => {
      if (typeof sql === "string" && sql.includes("run_late_fees_all")) {
        return { rows: [{ r: tally }] };
      }
      if (typeof sql === "string" && sql.includes("ops_job_run_started")) return { rows: [{ id: "1" }] };
      if (typeof sql === "string" && sql.includes("ops_job_run_finished")) {
        recorded.push(params);
        return { rows: [] };
      }
      if (typeof sql === "string" && sql.includes("platform_automation_actor")) return { rows: [{ user_id: "u" }] };
      return realQuery(sql, params);
    };
    return client;
  };
  try {
    const saved = process.env.CRON_SECRET;
    process.env.CRON_SECRET = "c".repeat(40);
    const res = await GET(new Request("https://example.invalid/api/cron/late-fees", {
      headers: { authorization: `Bearer ${"c".repeat(40)}` },
    }));
    process.env.CRON_SECRET = saved;
    return { status: res.status, body: await res.json(), recorded };
  } finally {
    pool.connect = realConnect;
  }
};

test("S5C6-9 a partial sweep answers 207 with the counts", async () => {
  const { status, body } = await drive({ schools: 4, penalties_applied: 9, failed: 2 });
  assert.equal(status, 207, `a sweep with 2 failed schools answered ${status}`);
  assert.equal(body.failed, 2);
  assert.equal(body.partial, true);
});

test("S5C6-10 a clean sweep still answers 200", async () => {
  const { status, body } = await drive({ schools: 4, penalties_applied: 9, failed: 0 });
  assert.equal(status, 200);
  assert.notEqual(body.partial, true);
});

test("S5C6-11 the liveness record says failed when schools failed", async () => {
  const { recorded } = await drive({ schools: 4, penalties_applied: 9, failed: 2 });
  const finish = recorded.find((p) => p && p[1] === "failed");
  assert.ok(finish, `the run was recorded as ok despite 2 failures: ${JSON.stringify(recorded)}`);
});
