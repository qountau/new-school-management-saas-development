/**
 * SABOTAGE TEST FOR SWEEP 3 (the grading edge case).
 *
 * Sweep 3 reports "every percentage has exactly one grade" and "overlap is impossible". Those
 * claims are only worth the detector behind them, so this script breaks both defences and
 * requires the sweep to fail:
 *
 *   1. the exclusion constraint `school_grading_scales_no_overlap` is dropped, and the sweep
 *      must then report that overlapping scales were ACCEPTED;
 *   2. the SQL resolver is replaced by the "obvious" implementation — `between min and max` —
 *      which is the bug the design exists to avoid (79.5 falls in no band and prints blank);
 *   3. both are restored and the sweep must be clean again.
 *
 * Run:  node --import tsx tests/audit/sweep-3-sabotage.mjs
 */
import "dotenv/config";
import pg from "pg";
import { spawn } from "node:child_process";

const SWEEP = "tests/audit/sweep-3-grading-edges.mjs";

const runSweep = () =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, ["--import", "tsx", SWEEP], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });

let failures = 0;
const say = (ok, msg) => {
  if (!ok) failures += 1;
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${msg}`);
};

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

// ---- original definitions, captured before anything is touched
const constraint = (await c.query(
  `select pg_get_constraintdef(oid) d from pg_constraint where conname='school_grading_scales_no_overlap'`)).rows[0]?.d;
const resolver = (await c.query("select pg_get_functiondef(p.oid) d from pg_proc p where p.proname='grade_for_percentage'")).rows[0]?.d;
if (!constraint || !resolver) throw new Error("fixture: could not capture the originals");

try {
  // ---- 1. baseline
  const base = await runSweep();
  say(base.code === 0 && /findings: 0/.test(base.out), `baseline sweep is clean (exit ${base.code})`);

  // ---- 2. drop the exclusion constraint
  console.log("\nthe exclusion constraint removed");
  await c.query("alter table public.school_grading_scales drop constraint school_grading_scales_no_overlap");
  const noConstraint = await runSweep();
  const overlapCaught = /accepted (a true overlap|touching at a single point|containment|identical bands|decimal overlap)/i.test(noConstraint.out);
  say(noConstraint.code !== 0 && overlapCaught, "the sweep reports overlapping scales being ACCEPTED");
  for (const line of noConstraint.out.split("\n").filter((l) => /FINDING/.test(l)).slice(0, 3)) console.log(`        ${line.trim()}`);
  await c.query(`alter table public.school_grading_scales add constraint school_grading_scales_no_overlap ${constraint}`);

  // ---- 3. the "obvious" resolver
  console.log("\nthe resolver replaced with `between min and max`");
  await c.query(`
    create or replace function public.grade_for_percentage(p_school uuid, p_percentage numeric)
    returns text language sql stable security definer set search_path to '' as $f$
      select g.name from public.school_grading_scales g
       where g.school_id = p_school
         and p_percentage between g.min_percentage and g.max_percentage
       limit 1;
    $f$;`);
  const naive = await runSweep();
  const blankCaught = /earned no grade at all|earned no grade/i.test(naive.out);
  say(naive.code !== 0 && blankCaught, "the sweep reports percentages that print a blank grade (79.5)");
  for (const line of naive.out.split("\n").filter((l) => /FINDING/.test(l)).slice(0, 3)) console.log(`        ${line.trim()}`);

  // ---- 4. restore both, require green
  await c.query(resolver);
  const after = await runSweep();
  say(after.code === 0 && /findings: 0/.test(after.out), `sweep clean again after restore (exit ${after.code})`);
} finally {
  const nowC = (await c.query(
    `select pg_get_constraintdef(oid) d from pg_constraint where conname='school_grading_scales_no_overlap'`)).rows[0]?.d;
  if (nowC !== constraint) {
    await c.query(`alter table public.school_grading_scales add constraint school_grading_scales_no_overlap ${constraint}`);
    console.log("  (constraint restored in cleanup)");
  }
  const nowR = (await c.query("select pg_get_functiondef(p.oid) d from pg_proc p where p.proname='grade_for_percentage'")).rows[0]?.d;
  if (nowR !== resolver) {
    await c.query(resolver);
    console.log("  (resolver restored in cleanup)");
  }
  await c.end();
}

console.log(`\n${failures ? `${failures} FAILURE(S)` : "both defences proven"}`);
process.exitCode = failures ? 1 : 0;
