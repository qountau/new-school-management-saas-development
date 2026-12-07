/**
 * Section 5, cycle 1 — finding C15-01 (High): two of the eight scheduled jobs could never do
 * their work, and nothing said so.
 *
 * VERIFIED against Vercel's own documentation (docs/schedules/migrate-from-cron-jobs, fetched
 * 2026-12-03): "Path schedules send a POST request by default, but Cron Jobs send GET." The
 * `crons` array in vercel.json is the legacy shape and always invokes the path with GET.
 *
 * Section 4 cycles 5 and 12 correctly made an irreversible purge opt-in: retention and R2
 * cleanup run live only for POST + dry_run=false. Both fixes are right, and together with a
 * GET-only scheduler they mean vercel.json's 04:00 and 04:30 entries have only ever produced a
 * dry run. The audit rows prove it: for a live sweep `record_storage_cleanup_run` writes
 * `dry_run = false`, and `retention_runs.dry_run` is written from the run's own flag, so a live
 * run is distinguishable in the database — the database simply never receives one.
 *
 * The failure mode is the dangerous one for an operations section: retention limits and orphaned
 * document cleanup quietly never happen, the cron reports HTTP 200 every night, and no dashboard
 * turns amber. A silent non-execution is not observably different from "nothing to do".
 *
 * The fix is a dispatcher route that a POST-capable scheduler calls: it authenticates ONCE, then
 * invokes the target job's own handler as a POST carrying that job's documented query string. The
 * job handlers keep their own auth check and their own default-dry-run, so this route adds a
 * trusted caller — it never removes a guard and never lets a GET cause a delete.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const vercel = JSON.parse(readFileSync("vercel.json", "utf8"));
const dispatchSrc = () => readFileSync("src/app/api/cron/dispatch/route.ts", "utf8");

/** Jobs whose live mode is opt-in (POST + dry_run=false) and therefore unreachable by a GET. */
const LIVE_ONLY_ON_POST = ["/api/cron/retention", "/api/cron/r2-cleanup"];

test("C15-1 every scheduled path is reachable by the scheduler that invokes it", () => {
  // A `crons` entry is invoked with GET. A path that only acts on POST is a schedule that
  // can never do anything; it must be scheduled through the POST-capable dispatcher instead.
  const unreachable = vercel.crons
    .map((c) => c.path)
    .filter((p) => LIVE_ONLY_ON_POST.includes(p));
  assert.deepEqual(
    unreachable,
    [],
    `vercel.json schedules ${unreachable.join(", ")} but a Cron Job invokes it with GET, ` +
      "so its live branch can never run",
  );
});

test("C15-2 the dispatcher exists, is unbuffered and is bounded", () => {
  const src = dispatchSrc();
  assert.match(src, /export const dynamic\s*=\s*"force-dynamic"/);
  assert.match(src, /export const runtime\s*=\s*"nodejs"/);
  assert.match(src, /maxDuration\s*=\s*\d+/);
  // It must be a POST-only entry point: that is the whole point of adding it.
  assert.match(src, /export async function POST/);
  assert.ok(
    !/export async function GET/.test(src),
    "the dispatcher must not answer GET — a GET-capable destructive path reintroduces C5-01",
  );
});

test("C15-3 the dispatcher authenticates once, fails closed, and compares safely", () => {
  const src = dispatchSrc();
  // Section 5 (S5-14): the check moved into one shared guard so a strength floor could not be
  // added to some routes and not others. The guarantee is the same and is now asserted on the
  // guard: a missing secret refuses, a wrong one is 401, the comparison is constant-time.
  assert.match(src, /authorizeCron\(req\)/,
    "the dispatcher must authenticate through the shared guard");
  assert.ok(!/timingSafeEqual/.test(src), "no hand-rolled comparison in the route");
  const guard = readFileSync("src/lib/cron/auth.ts", "utf8");
  assert.match(guard, /if\s*\(!secret\)/, "a missing CRON_SECRET must refuse rather than run unauthenticated");
  assert.match(guard, /bearerMatches\(/, "the secret must be compared with the constant-time helper, not ===");
  assert.match(guard, /status:\s*503/);
  assert.match(guard, /status:\s*401/);
});

test("C15-4 the dispatcher only ever reaches an allowlisted job", async () => {
  // A dispatcher that takes a target from the request is an SSRF-shaped capability: it can
  // turn one secret into every route on the deployment. The allowlist must be static.
  const src = dispatchSrc();
  assert.match(src, /const\s+JOBS\s*=\s*\{[\s\S]*?retention/, "no static job allowlist");
  assert.match(src, /const\s+JOBS\s*=\s*\{[\s\S]*?"r2-cleanup"/, "no static job allowlist");
  // The requested name is looked up in the table; it must never be interpolated into a URL or
  // a path that is fetched.
  assert.match(src, /JOBS\[/);
  assert.ok(
    !/fetch\(\s*`[^`]*\$\{/.test(src),
    "the dispatcher must not build a request URL from request input",
  );
});

test("C15-5 a live dispatch is always a live POST — never a downgraded dry run", async () => {
  const src = dispatchSrc();
  // The dispatcher forwards `dry_run=false` and method POST. A dry run is what we are fixing,
  // so a dispatch entry must be able to express "live"; anything less is a silent no-op.
  assert.match(src, /dry_run=false/, "the dispatcher cannot request a live run at all");
  assert.match(src, /method:\s*"POST"/);
});

test("C15-6 the dispatcher's answers cannot be mistaken for success", async () => {
  // If the target job answers 503 (CRON_SECRET unset on the callee) or 401, a dispatcher that
  // returns only its own 200 hides a job that did not run. The dispatcher reports per-job
  // status and fails when any job failed.
  const src = dispatchSrc();
  assert.match(src, /status:\s*res\.ok\s*\?\s*"ok"\s*:\s*"failed"/,
    "a non-2xx answer from the job is not reported as a failure");
  assert.match(src, /status:\s*timedOut\s*\?\s*"timeout"/, "a timeout is not distinguishable");
  assert.match(src, /status:\s*failed\.length\s*\?\s*502\s*:\s*200/,
    "the dispatcher answers 200 even when a job failed");
});

test("C15-7 the jobs vercel.json still schedules are all still authenticated", () => {
  // Adding a dispatcher must not become a reason to loosen the jobs themselves.
  for (const job of ["invoices", "reminders", "sms", "late-fees", "platform-renewals", "platform-sync"]) {
    const src = readFileSync(`src/app/api/cron/${job}/route.ts`, "utf8");
    // S5-14: the bearer check lives in the shared guard, which every route must call.
    assert.match(src, /authorizeCron\(req\)/, `${job} does not authenticate its request`);
    assert.match(src, /if\s*\(!auth\.ok\)/, `${job} does not refuse an unauthorised request`);
  }
});
