/**
 * Section 1 — RPC scope audit.
 *
 * Question this answers: of the SECURITY DEFINER functions an ordinary signed-in user can call,
 * which ones never reach an authorization check — directly or through anything they delegate to?
 *
 * Why a call graph and not a grep. A regex over each definition reports false positives, because
 * the usual pattern is a thin wrapper: `void_expense` contains no permission check of its own, it
 * calls `decide_expense`, which does. Reading only the top level flags it wrongly. But the same
 * blind spot hides the real defect in the other direction: a wrapper that delegates to a helper
 * which checks the WRONG thing still "looks" guarded. So this tool reports the unguarded set for a
 * human to read, and never declares a function safe.
 *
 * Mode: read-only. It queries catalogs and prints names. It needs no writes, so it can run against
 * a disposable database or, read-only, against Neon.
 *
 *   node scripts/audit-rpc-scope.mjs
 *   DATABASE_URL=... node scripts/audit-rpc-scope.mjs --json
 */
import pg from "pg";

/** A function that establishes WHO is asking, or WHAT they may do in a given school. */
const GUARD = /\b(has_permission|is_platform_admin|platform_assert_admin|auth\.uid|is_school_member|is_school_staff|is_school_leader|is_guardian_of|is_school_guardian|is_teacher|is_teaching_only|teaches_class|teaches_student|financ(e|ial)_scope|visible_student_scope|ceiling_scope|export_visible_student_ids|my_[a-z_]+|is_own_[a-z_]+|may_view_student|may_read_attendance_record|may_view_support_ticket_id|can_view_invoice|can_view_payment|can_view_profile|can_edit_support_ticket|portal_can_view_published_exam)\b/;

/**
 * Functions that are deliberately open, each with the reason. An entry here is a claim that must
 * stay true: if the body changes so the reason no longer holds, this list is wrong.
 */
const DELIBERATELY_OPEN = {
  // --- Capability-addressed: the unguessable token IS the authorization, and no session exists ---
  public_gateway_order:
    "Addressed by an unguessable provider token, not a school id. It must work before any session exists (the payer has no account). Returns only that one order.",
  settle_verified_platform_order:
    "Same shape: single-use verified token, platform (subscription) orders only.",

  // --- Pure predicates and helpers. Each is an oracle only if the caller already knows the UUID ---
  is_system_role:
    "Read-only. Answers whether a role id is a system role in a school. Needs two UUIDs to ask; discloses no tenant data beyond that bit.",
  grade_for_percentage:
    "Read-only computation over a school's grading bands. Returns a letter, not pupil data. Needs the school UUID.",
  money_period_is_closed:
    "Read-only. Answers whether a month is closed for a school. Needs the school UUID; discloses one bit.",
  attendance_record_matches_enrolment:
    "Read-only EXISTS predicate used by attendance RLS. Answers only whether a pupil belongs to a session's class on its date. Needs both UUIDs.",
  _money_period_lock:
    "Takes a transaction-scoped advisory lock keyed on school+month. Writes nothing. RESIDUAL RISK, documented not dismissed: a caller who knows another school's UUID could hold that lock for the life of its transaction and delay that school's finance writes. Reachable only from server-side code (end users cannot name an RPC), and bounded by the transaction, so accepted as LOW — revisit if an RPC endpoint is ever exposed.",
  _money_periods_lock:
    "As _money_period_lock, over a date array. Same residual risk, same reason.",
};

const argCount = (args) => (args.trim() === "" ? 0 : args.split(",").length);

async function main() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    // Every routine whose body we can read, so delegation targets are known even if unprivileged.
    const { rows: all } = await client.query(`
      select n.nspname || '.' || p.proname as name,
             p.proname,
             p.prosecdef,
             pg_get_function_identity_arguments(p.oid) as args,
             pg_get_functiondef(p.oid) as body,
             p.proacl::text as acl
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.prokind = 'f'
    `);

    // The population: SECURITY DEFINER, reachable by `authenticated` (explicit grant, or PUBLIC).
    const callable = all.filter(
      (f) => f.prosecdef && (f.acl === null || /authenticated=|=X\//.test(f.acl) && /(=|authenticated)=X/.test(f.acl)),
    );
    const byName = new Map();
    for (const f of all) {
      const list = byName.get(f.proname) ?? [];
      list.push(f);
      byName.set(f.proname, list);
    }

    /** Names this body calls, matched against known routine names. */
    const callees = (body) => {
      const out = new Set();
      for (const name of byName.keys()) {
        if (name === body) continue;
        // `public.foo(` or a bare `foo(`
        if (new RegExp(`(^|[^\\w.])public\\.${name}\\s*\\(`, "i").test(body) || new RegExp(`(^|[^\\w.])${name}\\s*\\(`, "i").test(body)) {
          out.add(name);
        }
      }
      return out;
    };

    /** Does `start` reach a guard, following delegation up to a fixed depth? */
    const reachesGuard = (start) => {
      const seen = new Set();
      const queue = [{ fn: start, depth: 0 }];
      let best = null;
      while (queue.length) {
        const { fn, depth } = queue.shift();
        if (seen.has(fn.proname) || depth > 4) continue;
        seen.add(fn.proname);
        if (GUARD.test(fn.body)) {
          const m = GUARD.exec(fn.body)[0];
          if (!best || depth < best.depth) best = { via: fn.proname, guard: m, depth };
          continue;
        }
        for (const name of callees(fn.body)) {
          for (const target of byName.get(name) ?? []) queue.push({ fn: target, depth: depth + 1 });
        }
      }
      return best;
    };

    const guarded = [];
    const unguarded = [];
    for (const f of callable) {
      const hit = reachesGuard(f);
      (hit ? guarded : unguarded).push({ ...f, hit, argc: argCount(f.args) });
    }

    // `f.name` is schema-qualified ("public.foo"); the table is keyed on the bare name.
    const openExplained = unguarded.filter((f) => DELIBERATELY_OPEN[f.proname]);
    const openUnexplained = unguarded.filter((f) => !DELIBERATELY_OPEN[f.proname]);
    // A documented exception that is now guarded is stale documentation, not a defect — say so.
    const staleDoc = Object.keys(DELIBERATELY_OPEN).filter(
      (name) => !unguarded.some((f) => f.proname === name),
    );

    if (process.argv.includes("--json")) {
      console.log(JSON.stringify({
        callable: callable.length,
        guarded: guarded.length,
        openExplained: openExplained.map((f) => f.name),
        openUnexplained: openUnexplained.map((f) => ({ name: f.proname, args: f.args })),
        staleDoc,
      }, null, 2));
    } else {
      console.log(`SECURITY DEFINER functions callable by "authenticated": ${callable.length}`);
      console.log(`  reach an authorization check (directly or via delegation): ${guarded.length}`);
      console.log(`  deliberately open, reason recorded: ${openExplained.length}`);
      for (const f of openExplained) console.log(`      ${f.proname}\n        ${DELIBERATELY_OPEN[f.proname]}`);
      console.log(`  UNEXPLAINED (read these): ${openUnexplained.length}`);
      for (const f of openUnexplained) console.log(`      ${f.proname}(${f.args})`);
      if (staleDoc.length) {
        console.log(`\n  stale exception documentation (function is now guarded): ${staleDoc.join(", ")}`);
      }
    }

    // Exit non-zero so CI and a human both notice an unexplained open function appearing.
    process.exitCode = openUnexplained.length > 0 ? 1 : 0;
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(`[audit-rpc-scope] ${e.message}`);
  process.exit(1);
});
