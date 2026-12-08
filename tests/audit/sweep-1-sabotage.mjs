/**
 * SABOTAGE TEST FOR THE INSTRUMENT.
 *
 * tests/audit/sweep-1-multi-id.mjs reports "no leaks" across 67 probes. A clean report from a
 * detector that has never been shown a defect is worth nothing: it might be blind. This script
 * proves the detector sees, per case:
 *
 *   1. baseline: run the sweep unmodified and require a clean result;
 *   2. mutate the live database to reintroduce a known flaw, assert the mutation is live, and
 *      require the sweep to FAIL naming that function and the mismatched argument;
 *   3. restore the definition byte for byte and require the sweep to pass again — so the failure
 *      is attributable to the mutation and not to ambient state.
 *
 * MEASURED while writing this: the first version of the void_invoice sabotage removed only the
 * `school_id = p_school` predicate from the SELECT and left it on the UPDATE. The sweep stayed
 * green, correctly: the function still refused to cross the tenant boundary because the write
 * was scoped even though the read was not. A sabotage that does not create a real hole proves
 * nothing about the detector — the sabotage itself has to be genuine.
 *
 * Run:  node --import tsx tests/audit/sweep-1-sabotage.mjs
 */
import pg from "pg";
import { spawn } from "node:child_process";

const SWEEP = "tests/audit/sweep-1-multi-id.mjs";

/**
 * Each case removes a real `school_id = p_school` predicate from a place where its absence
 * actually lets a caller touch the other tenant: the write, not just the read.
 */
const CASES = [
  {
    name: "positive control: void_invoice with BOTH tenant predicates removed (the report_card bug, transplanted)",
    fn: "void_invoice",
    pairs: [
      ["where school_id = p_school and id = p_invoice for update;", "where id = p_invoice for update;"],
      ["update public.invoices set status = 'void', void_reason = btrim(p_reason)\n   where school_id = p_school and id = p_invoice;",
       "update public.invoices set status = 'void', void_reason = btrim(p_reason)\n   where id = p_invoice;"],
    ],
    expect: { fn: "void_invoice", match: /changed tenant B's state on a mismatched call/ },
  },
  {
    name: "report_card loses the tenant predicate it was fixed for (the original bug)",
    fn: "report_card",
    pairs: [["from public.students st where st.school_id = p_school and st.id = p_student",
             "from public.students st where st.id = p_student"]],
    expect: { fn: "report_card", match: /answered .* for tenant B's id/ },
  },
  {
    name: "report_card_for_teacher loses BOTH guards on the pupil lookup (belt and braces)",
    fn: "report_card_for_teacher",
    pairs: [
      ["select 1 from public.students st\n                  where st.school_id = p_school and st.id = p_student",
       "select 1 from public.students st\n                  where st.id = p_student"],
      ["and public.teaches_student(p_school, p_student)\n", "and public.teaches_student(p_school, p_student) is not null\n"],
    ],
    expect: { fn: "report_card_for_teacher", match: /answered .* for tenant B's id/ },
  },
  {
    name: "can_view_invoice answers true for another tenant's invoice (a gate leaking a permission)",
    fn: "can_view_invoice",
    pairs: [["select 1 from public.invoices i where i.school_id = p_school and i.id = p_invoice",
             "select 1 from public.invoices i where i.id = p_invoice"]],
    expect: { fn: "can_view_invoice", match: /answered neutral:true for tenant B's id/ },
  },
];

const runSweep = () =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, ["--import", "tsx", SWEEP], {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

const backups = new Map();
let failures = 0;
/** Per-case tally: a failure in one case must never abort the next one's reasoning. */
const say = (state, ok, msg) => {
  if (!ok) {
    failures += 1;
    state.caseFailed = true;
  }
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${msg}`);
};

try {
  // ---- 1. baseline
  const state0 = { caseFailed: false };
  const base = await runSweep();
  const baseClean = base.code === 0 && /findings: 0/.test(base.out);
  say(state0, baseClean, `baseline sweep is clean (exit ${base.code}, ${(base.out.match(/probes: \d+/) || [])[0]})`);
  if (!baseClean) {
    console.log(base.out.split("\n").filter((l) => /FINDING|probes:/.test(l)).join("\n"));
    throw new Error("baseline is not clean — fix the harness before sabotaging");
  }

  for (const kase of CASES) {
    const state = { caseFailed: false };
    console.log(`\n${kase.name}`);
    const original = (await c.query("select pg_get_functiondef(p.oid) d from pg_proc p where p.proname = $1", [kase.fn])).rows[0]?.d;
    if (!original) throw new Error(`no function ${kase.fn}`);
    backups.set(kase.fn, original);

    let mutated = original;
    for (const [from, to] of kase.pairs) {
      const next = mutated.replace(from, to);
      // An anchor that does not match would silently leave the guard in place, and a green
      // sweep would then be read as "no hole" instead of "no mutation".
      if (next === mutated) throw new Error(`sabotage anchor not found in ${kase.fn}: ${from.slice(0, 60)}`);
      mutated = next;
    }

    await c.query(mutated);
    const live = (await c.query("select pg_get_functiondef(p.oid) d from pg_proc p where p.proname = $1", [kase.fn])).rows[0].d;
    say(state, kase.pairs.every(([from]) => !live.includes(from)) && live !== original,
      `${kase.fn} mutated in the live database (${kase.pairs.length} predicate(s) removed)`);
    if (state.caseFailed) throw new Error("mutation did not deploy");

    const r = await runSweep();
    // MEASURED: `find(...) ?? ""` still handed back undefined, because find returns undefined
    // and `??` never saw it — the crash was in my harness, not in the sweep.
    // A sabotaged function can be caught on more than one ground at once (a cross-tenant write
    // also changes the answer), so the case declares WHICH evidence it demands.
    const lines = r.out.split("\n").filter((l) => l.includes("FINDING:") && l.includes(kase.fn));
    const line = lines.find((l) => kase.expect.match.test(l)) || "";
    if (!lines.length) console.log(`        (no finding line; sweep tail follows)\n${r.out.trim().split("\n").slice(-6).map((l) => "        " + l).join("\n")}`);
    say(state, r.code !== 0 && Boolean(line),
      `sweep FAILED on the sabotage (exit ${r.code}) and reported ${kase.expect.match}`);
    for (const l of lines) console.log(`        ${l.trim()}`);
    say(state, /arg [01]/.test(line), "the report names the mismatched argument");

    // ---- 3. restore verbatim and require green
    await c.query(backups.get(kase.fn));
    const restored = (await c.query("select pg_get_functiondef(p.oid) d from pg_proc p where p.proname = $1", [kase.fn])).rows[0].d;
    say(state, restored === backups.get(kase.fn), `${kase.fn} restored byte for byte`);
    const after = await runSweep();
    say(state, after.code === 0 && /findings: 0/.test(after.out), `sweep clean again after restore (exit ${after.code})`);
  }
} finally {
  for (const [fn, ddl] of backups) {
    const now = (await c.query("select pg_get_functiondef(p.oid) d from pg_proc p where p.proname = $1", [fn])).rows[0]?.d;
    if (now !== ddl) {
      await c.query(ddl);
      console.log(`  (restored ${fn} in cleanup)`);
    }
  }
  await c.end();
}

console.log(`\n${failures ? `${failures} FAILURE(S)` : "all sabotage cases caught"}`);
process.exitCode = failures ? 1 : 0;
