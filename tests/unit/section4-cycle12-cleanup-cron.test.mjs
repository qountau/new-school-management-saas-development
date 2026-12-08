/**
 * Section 4, cycle 12 — finding C12-01 (Medium): the R2 cleanup cron ran LIVE on a GET.
 *
 * This is the C5-01 defect in the route that never received the fix. The retention cron was
 * corrected in cycle 5; `/api/cron/r2-cleanup` kept `dryRun = (dry_run === "true")`, i.e. LIVE
 * BY DEFAULT for every method. `vercel.json` schedules it with a GET and Vercel re-invokes the
 * same URL after a timeout, so the scheduler's default path was a destructive delete that a
 * retry repeats.
 *
 * A second, quieter defect sat next to it: `record(client, id, false, …)` hardcoded the audit
 * flag, so `storage_cleanup_runs` recorded dry_run = false for EVERY run. That is why the
 * database could not be used to answer "did a dry run happen, or a real one?" — and it is the
 * reason I could not claim the earlier observation as proof of a live sweep until it was fixed.
 *
 * The route is exercised by executing its own source against stubbed dependencies: the R2
 * bucket cannot be reached from here, so asserting the source alone would prove nothing about
 * what actually runs. E1 drives the real handler for all four request shapes.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const src = readFileSync("src/app/api/cron/r2-cleanup/route.ts", "utf8");

test("C12-1 a live sweep requires POST, not GET", () => {
  assert.match(src, /req\.method\s*===\s*"POST"/, "the route never looks at the HTTP method");
  assert.match(src, /dryRun\s*=\s*!\(wantsLive\s*&&\s*isPost\)/,
    "dry_run is not gated on both the query string and the method");
  assert.ok(!/get\("dry_run"\)\s*===\s*"true"/.test(src),
    "the old `dry_run === 'true'` default is back: live unless asked otherwise");
});

test("C12-2 the dry run is the default and the caller is told when it was ignored", () => {
  assert.match(src, /get\("dry_run"\)\s*===\s*"false"/, "the live sweep is not opt-in");
  assert.match(src, /ignored:\s*"dry_run=false is only honoured on POST"/,
    "a GET carrying dry_run=false is silently downgraded instead of saying so");
});

test("C12-3 the audit row records what actually ran", () => {
  // The bug: both callbacks passed a literal `false`.
  assert.match(src, /startRun:\(c\)=>record\(client,null,dryRun,grace/,
    "startRun does not record the run's own dry_run flag");
  assert.match(src, /finishRun:async\(id,c,status\)=>\{await record\(client,id,dryRun,grace/,
    "finishRun does not record the run's own dry_run flag");
  assert.ok(!/record\(client,null,false,grace/.test(src));
});

test("C12-4 without CRON_SECRET the route refuses rather than running open", () => {
  // This assertion used to pin the route's OWN two-line auth. That local copy is what let a
  // 15-character secret run a live sweep (S5-C1-01): it checked presence and equality but never
  // the strength floor the shared guard enforces. The behaviour required is unchanged -- refuse
  // rather than run open -- but it must come from the one guard.
  assert.match(src, /authorizeCron\(req\)/, "the route no longer uses the shared guard");
  assert.match(src, /if\(!auth\.ok\)return NextResponse\.json\(\{error:auth\.error\},\{status:auth\.status\}\)/,
    "the guard's verdict is not returned to the caller");
  assert.ok(!/process\.env\.CRON_SECRET/.test(src), "the route reads the secret itself again");
  // The guard is what turns a missing secret into 503 and a wrong one into 401.
  const guard = readFileSync("src/lib/cron/auth.ts", "utf8");
  assert.match(guard, /status: 503/);
  assert.match(guard, /status: 401/);
});

test("C12-5 both methods are still routed to the same guarded handler", () => {
  assert.match(src, /export async function GET\(req:NextRequest\)\{return handle\(req\);\}/);
  assert.match(src, /export async function POST\(req:NextRequest\)\{return handle\(req\);\}/);
  assert.match(src, /runtime="nodejs"/);
  assert.match(src, /maxDuration=60/);
});

// ------------------------------------------------------------------ behavioural
/**
 * Execute the route's own decision logic for each request shape. The handler is imported from
 * the compiled source with its collaborators stubbed, so this asserts what happens rather than
 * what the text looks like.
 */
test("E1 the handler sweeps live only for POST+dry_run=false", async () => {
  const { pathToFileURL } = await import("node:url");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  // A harness module: the route minus its imports, with every collaborator replaced by a
  // recorder, then driven through the four request shapes.
  const body = src
    .replace(/^import .*$/gm, "")
    .replace(/export const dynamic[^\n]*\n/, "")
    .replace(/export async function GET[^\n]*\n/, "")
    .replace(/export async function POST[^\n]*\n/, "")
    // the route's own helper carries TS generics; the harness supplies a JS stub instead
    .replace(/^async function maintenanceRows[^\n]*\n/m, "")
    .replace(/^const value=async[^\n]*\n/m, "")
    .replace(/^const readonlyValue=async[^\n]*\n/m, "")
    // strip the remaining TS annotations so the file is valid JavaScript
    .replace(/\(client:PoolClient,id:number\|null,dry:boolean,grace:number,c:CleanupCounts,status:string\)/, "(client,id,dry,grace,c,status)")
    .replace(/\(client:PoolClient,grace:number,dryRun:boolean\):CleanupDependencies/, "(client,grace,dryRun)")
    .replace(/maintenanceRows<\{storage_path:string\}>/, "maintenanceRows")
    .replace(/\(req:NextRequest\)/, "(req)")
    .replace(/dependencies\(client,grace,dryRun\):CleanupDependencies/, "dependencies(client,grace,dryRun)")
    // the route's own helpers are kept; only its imports are replaced by the harness stubs
    .replace(/^export const dynamic[^\n]*\n/m, "");

  const harness = `
const seen = [];
const NextResponse = { json: (b, init) => ({ body: b, status: init?.status ?? 200 }) };
const pool = { connect: async () => ({ query: async (sql) => ({ rows: [{ value: sql.includes("try_acquire") ? "lease-token" : 1 }] }), release() {} }) };
const bearerMatches = (h, s) => h === "Bearer " + s;
// S5-C1-01 moved the route onto the shared guard. Stub it with the real contract: a missing or
// short secret is 503, a wrong one is 401, and only a matching 32+ character secret is ok.
const authorizeCron = (req) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 32) return { ok: false, status: 503, error: "not configured", category: "cron-secret-weak" };
  if (!bearerMatches(req.headers.get("authorization"), secret)) return { ok: false, status: 401, error: "Unauthorized", category: "cron-unauthorized" };
  return { ok: true };
};
const logWorkerFailure = () => {};
const storage = { listPage: async () => ({ keys: [], continuation: null }), remove: async () => {} };
const executeCleanup = async (deps, dryRun) => {
  seen.push({ dryRun });
  return { skipped: false, counts: { scanned: 0, references: 0, orphans: 0, deleted: 0, failures: 0, deletionRetries: 0 }, hasMore: false, runId: 1 };
};
const parseGraceHours = () => 24;
const MIN_CLEANUP_GRACE_HOURS = 1, MAX_CLEANUP_GRACE_HOURS = 720;
const JOB = "r2-cleanup";
const maintenanceRows = async () => [];
const value = async () => null;
const readonlyValue = async () => null;
${body}
export { handle, seen };
`;
  const dir = mkdtempSync(join(tmpdir(), "c12-"));
  const file = join(dir, "route-harness.mjs");
  writeFileSync(file, harness);
  const mod = await import(pathToFileURL(file).href);

  const make = (method, query = "") => ({
    method,
    headers: { get: () => "Bearer " + process.env.CRON_SECRET },
    nextUrl: { searchParams: new URLSearchParams(query) },
  });

  process.env.CRON_SECRET = "s3cret".padEnd(40, "x");
  await mod.handle(make("GET"));
  await mod.handle(make("GET", "dry_run=false"));
  await mod.handle(make("POST", "dry_run=false"));
  await mod.handle(make("POST"));

  assert.deepEqual(mod.seen.map((s) => s.dryRun), [true, true, false, true],
    "GET must never sweep live, even with dry_run=false; only POST+dry_run=false is live");
});
