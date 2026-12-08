/**
 * SWEEP 3 — the grading edge case.
 *
 * Three questions, each answered by measurement rather than by reading the resolver:
 *
 *   1. Does every percentage have exactly ONE grade — never zero, never two?
 *      Measured across 0, 69.5, 79.5, 100 and a 0.25-step grid over 0..100.
 *   2. Is an overlapping scale mathematically impossible — does the database refuse every
 *      overlapping or merely touching band, no matter how it is written?
 *      Measured by attempting each shape and requiring 23P01.
 *   3. Does the TypeScript resolver and the SQL resolver agree? The settings form refuses a
 *      scale using one rule and the report card grades with another; if they disagree, a school
 *      is told its scale is fine and then a pupil prints with the wrong letter.
 *
 * Everything runs against the live database, inside one rolled-back transaction.
 *
 * Run:  node --import tsx tests/audit/sweep-3-grading-edges.mjs
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { gradeForPercentage, validateScale } from "../../src/lib/grading.ts";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL, statement_timeout: 30000 });
const findings = [];
const rows = [];
const fail = (what, detail) => findings.push({ what, detail });

await c.connect();
await c.query("begin");

// ---------------------------------------------------------------- fixture: one school, three bands
const tag = randomUUID().slice(0, 8);
const platform = randomUUID();
const owner = randomUUID();
for (const [id, email] of [[platform, `p${tag}@sweep3.test`], [owner, `o${tag}@sweep3.test`]]) {
  await c.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
}
await c.query("insert into public.platform_admins(user_id) values($1)", [platform]);
await c.query("set local role authenticated");
await c.query("select set_config('request.jwt.claim.sub',$1,true)", [platform]);
const school = (await c.query("select public.platform_create_school($1,$2,$3,'primary','Dodoma') id",
  [owner, `Grading ${tag}`, `grading-${tag}`])).rows[0].id;
await c.query("reset role");
await c.query("select set_config('request.jwt.claim.sub','',true)");

/** A scale in the shape a school actually publishes: whole numbers, published bands. */
const SCALE = [
  { name: "A", min: 80, max: 100 },
  { name: "B", min: 70, max: 79 },
  { name: "C", min: 0, max: 69 },
];

const seed = async (bands) => {
  await c.query("delete from public.school_grading_scales where school_id=$1", [school]);
  for (const b of bands) {
    await c.query(`insert into public.school_grading_scales(school_id,name,min_percentage,max_percentage,description)
      values($1,$2,$3,$4,$5)`, [school, b.name, b.min, b.max, b.description ?? null]);
  }
};
const sqlGrade = async (pct) =>
  (await c.query("select public.grade_for_percentage($1,$2) g", [school, pct])).rows[0].g;

// ---------------------------------------------------------------- 1. exactly one grade
await seed(SCALE);

const named = [0, 0.01, 69, 69.5, 69.99, 70, 79.5, 79.99, 80, 99.99, 100];
for (const pct of named) {
  const got = await sqlGrade(pct);
  const ts = gradeForPercentage(SCALE, pct);
  rows.push({ pct, sql: got ?? "NULL", ts: ts ?? "NULL", agree: got === ts ? "yes" : "NO" });
  if (got === null) fail(`the percentage ${pct} earned no grade at all`, "a pupil would print blank");
  if (got !== ts) fail(`resolvers disagree at ${pct}`, `SQL says ${got}, TypeScript says ${ts}`);
}

// the dense grid: every quarter point, plus the exact boundaries
let blanks = 0;
let mismatches = 0;
for (let pct = 0; pct <= 100; pct += 0.25) {
  const got = await sqlGrade(pct);
  if (got === null) blanks += 1;
  if (got !== gradeForPercentage(SCALE, pct)) mismatches += 1;
}
if (blanks) fail(`${blanks} of 401 grid percentages earned no grade`, "the scale should cover 0..100");
if (mismatches) fail(`${mismatches} of 401 grid percentages disagree between TS and SQL`, "one rule, two implementations");
console.log(`grid: ${401 - blanks}/401 graded, ${401 - mismatches}/401 agreeing between TS and SQL`);

// The specific three the audit named, with the expectation stated as a RULE rather than a
// hunch: a percentage earns the band with the highest lower bound it has reached, so a pupil
// must REACH 70 to earn B. 69.5 has not, and earns C. (My first version of this table expected
// B for 69.5 — the harness was wrong, the resolver was right. Recorded because "the audit is
// always right" is exactly the assumption that lets a wrong expectation become a false fix.)
for (const [pct, expected, why] of [
  [0, "C", "the floor of the scale"],
  [69.5, "C", "69.5 has not reached the 70 threshold for B"],
  [69.999, "C", "still short of 70"],
  [70, "B", "the threshold itself earns B"],
  [100, "A", "the ceiling of the scale"],
]) {
  const got = await sqlGrade(pct);
  if (got !== expected) fail(`${pct}% should be ${expected} (${why})`, `got ${got}`);
}

// ---------------------------------------------------------------- 2. overlap: impossible?
// Each of these is a scale a person could plausibly write. The database must refuse every one.
const OVERLAPS = [
  { why: "a true overlap", bands: [{ name: "A", min: 80, max: 100 }, { name: "B", min: 75, max: 85 }] },
  { why: "touching at a single point", bands: [{ name: "A", min: 80, max: 100 }, { name: "B", min: 70, max: 80 }] },
  { why: "containment", bands: [{ name: "A", min: 0, max: 100 }, { name: "B", min: 40, max: 60 }] },
  { why: "identical bands", bands: [{ name: "A", min: 50, max: 60 }, { name: "B", min: 50, max: 60 }] },
  { why: "decimal overlap", bands: [{ name: "A", min: 79.5, max: 100 }, { name: "B", min: 60, max: 79.6 }] },
];
for (const kase of OVERLAPS) {
  await c.query("savepoint ov");
  let refused = null;
  try {
    await seed(kase.bands);
  } catch (e) {
    refused = e.code;
  }
  await c.query("rollback to savepoint ov");
  rows.push({ pct: kase.why, sql: refused ?? "ACCEPTED", ts: validateScale(kase.bands, { requireCoverage: true }).map((p) => p.kind).join(",") || "accepted", agree: "" });
  if (refused !== "23P01") fail(`the database accepted ${kase.why}`, `expected 23P01, got ${refused ?? "no error"}`);
  // and the form must refuse it too, or the school is told to save what the DB will reject
  const tsProblems = validateScale(kase.bands, { requireCoverage: true });
  if (tsProblems.length === 0) fail(`the form accepted ${kase.why}`, "a save would fail at the database with no explanation");
}

// ---------------------------------------------------------------- 3. shapes that are legal but sharp
const SHAPES = [
  { why: "a single band 0-99", bands: [{ name: "Pass", min: 0, max: 99 }], expect: { 100: "Pass", 0: "Pass" } },
  { why: "a scale starting at 60", bands: [{ name: "A", min: 80, max: 100 }, { name: "B", min: 60, max: 79 }], expect: { 0: null, 59.9: null, 60: "B", 100: "A" } },
  { why: "one band per integer", bands: Array.from({ length: 101 }, (_, i) => ({ name: `G${i}`, min: i, max: i })), expect: { 0: "G0", 69.5: "G69", 100: "G100" } },
];
for (const shape of SHAPES) {
  await c.query("savepoint shape");
  let err = null;
  try { await seed(shape.bands); } catch (e) { err = e; }
  if (err) {
    await c.query("rollback to savepoint shape");
    rows.push({ pct: shape.why, sql: `rejected ${err.code}`, ts: "", agree: "" });
    fail(`a legal scale was rejected: ${shape.why}`, `${err.code} ${err.message}`);
    continue;
  }
  for (const [pct, expected] of Object.entries(shape.expect)) {
    const got = await sqlGrade(Number(pct));
    if (got !== expected) fail(`${shape.why}: ${pct}% should be ${expected ?? "null"}`, `got ${got ?? "null"}`);
    const ts = gradeForPercentage(shape.bands, Number(pct));
    if (ts !== expected) fail(`${shape.why}: TS says ${ts ?? "null"} for ${pct}% where SQL says ${expected ?? "null"}`, "resolver disagreement");
  }
  await c.query("rollback to savepoint shape");
}

// ---------------------------------------------------------------- report
console.table(rows);
console.log(`\nchecks: ${rows.length}, findings: ${findings.length}`);
for (const f of findings) console.log(`  FINDING: ${f.what} — ${f.detail}`);

await c.query("rollback");
await c.end();
process.exitCode = findings.length ? 1 : 0;
