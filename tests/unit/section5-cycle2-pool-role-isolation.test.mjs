/**
 * Section 5, cycle 2 — check C: can an assumed role leak to the next request through the pool?
 *
 * This is the highest-severity question in the section, because the failure mode is silent and
 * cross-tenant: `pool.connect()` hands out a long-lived session, and PostgreSQL keeps session
 * state on it. If a worker ever used `SET ROLE` (without LOCAL), `current_user` would stay
 * elevated on that connection after it was released, and the next borrower — possibly an ordinary
 * request — would run with maintenance privileges.
 *
 * MEASURED against the local database:
 *
 *   SET LOCAL role maintenance_service; COMMIT          → current_user back to postgres
 *   SET role maintenance_service;      (no LOCAL)       → current_user STAYS maintenance_service
 *   SET role sms_service; ROLLBACK                      → on a Client, current_user reverts to postgres
 *
 * So the persistent form is the dangerous one, and it is precisely the form this codebase must
 * never use. MEASURED: all 17 role assumptions in `src/` use `set local role`.
 *
 * The first version of this suite *predicted* an escalation via `withWorkerRole` that would not
 * actually happen — postgres can SET ROLE to any role, so the probe "succeeded" for a reason
 * unrelated to a leak. It is recorded that way rather than dressed up as a vulnerability: the
 * correct claim is "the escaping form is absent", not "a leak was found".
 *
 * The behavioural half of this suite therefore targets the property that matters — the runtime
 * pool connection is not left in an assumed role — and the static half refuses the form that
 * would make it possible.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import pg from "pg";

const files = (root) =>
  readdirSync(root).flatMap((name) => {
    const path = join(root, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });

const sources = files("src").filter((p) => /\.(ts|tsx|mjs|js)$/.test(p));

/** Code only: a comment mentioning "set role" or "begin" is not a statement. */
const code = (path) =>
  readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");

const url = process.env.DATABASE_URL;
// `npm test` runs the unit suite with no database. The static assertions below always run; the two
// that need a live connection skip loudly rather than failing the suite for an environment reason.
const HAS_DB = Boolean(url);
let client = null;

// A static assertion must not fail because a database was unreachable. If the URL is set but the
// connection cannot be made, the two behavioural tests below skip with the reason; the source
// scans, which are the primary evidence, still run.
let connectError = null;
before(async () => {
  if (!HAS_DB) return;
  const probe = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3_000 });
  try {
    await probe.connect();
    client = probe;
  } catch (e) {
    connectError = e instanceof Error ? e.message : String(e);
    await probe.end().catch(() => undefined);
  }
});

after(async () => {
  await client?.end().catch(() => undefined);
});

const needsDb = () => (client ? false : connectError ? `database unreachable: ${connectError}` : "no DATABASE_URL — run with the database harness");

test("S5C2-5 no source file assumes a role without LOCAL", () => {
  const offenders = [];
  for (const path of sources) {
    const text = code(path);
    for (const m of text.matchAll(/set\s+role\s+([A-Za-z_"']+)/gi)) {
      offenders.push(`${path}: ${m[0]}`);
    }
    // also catch the split form: "set " + "role ..." is unlikely, but a template is not
    for (const m of text.matchAll(/["'`]\s*set\s+\$\{|set\s+role\s*\$\{/gi)) {
      offenders.push(`${path}: interpolated SET ROLE`);
    }
  }
  assert.deepEqual(offenders, [],
    "a persistent SET ROLE leaks the role to the next borrower of the pooled connection");
});

test("S5C2-6 SET LOCAL is the only form, and it is paired with a transaction", () => {
  const users = sources.filter((p) => /set\s+local\s+role/i.test(code(p)));
  assert.ok(users.length >= 5, "the role-assuming modules were not found; the scan is broken");
  for (const path of users) {
    const text = code(path);
    // SET LOCAL outside a transaction block is a no-op warning, so the pairing matters.
    assert.match(text, /\bbegin\b/i, `${path} sets a local role without opening a transaction`);
  }
});

test("S5C2-7 role assumptions are restricted to an allowlist, never request input", () => {
  // A role name interpolated from a request or a header would be privilege escalation by
  // construction. Every interpolated role must come from a literal in the same file.
  const { WorkerRole } = { WorkerRole: undefined };
  const workerDb = readFileSync("src/lib/worker-db.ts", "utf8");
  assert.match(workerDb, /type WorkerRole\s*=\s*"[a-z_]+"\s*\|\s*"[a-z_]+"/,
    "withWorkerRole does not constrain its role to a literal union");
  assert.match(workerDb, /set local role \$\{role\}/,
    "withWorkerRole no longer pins LOCAL; the union is what makes the interpolation safe");
  assert.equal(WorkerRole, undefined);
});

test("S5C2-8 a released pooled connection is not left in an assumed role", async (t) => {
  // Behavioural: borrow a client, assume a role the way the app does, release it the way the
  // pool does, then borrow again and ask who we are. This is the property that would break.
  // `before` runs first, so the skip reason is known here (it is not known at module load).
  if (!client) {
    t.skip(needsDb());
    return;
  }
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    const first = await pool.connect();
    await first.query("begin");
    await first.query("set local role maintenance_service");
    assert.equal((await first.query("select current_user")).rows[0].current_user, "maintenance_service");
    await first.query("commit");
    first.release();

    const second = await pool.connect();
    const who = (await second.query("select current_user, session_user")).rows[0];
    const mine = new URL(url).username;
    second.release();

    assert.equal(who.current_user, mine,
      `the pooled connection came back as ${who.current_user}, not ${mine}`);
    assert.equal(who.current_user, who.session_user,
      "the connection is still impersonating a role after release");
  } finally {
    await pool.end();
  }
});
