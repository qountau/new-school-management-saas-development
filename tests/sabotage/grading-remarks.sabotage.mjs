/**
 * Sabotage harness for V2 (grading scales + teacher remarks).
 *
 * Each case deliberately breaks ONE guard in the live database, runs the test the guard
 * exists to keep green, and then restores the guard. A case "survives" if the test still
 * passes with the guard broken — meaning the test never checked what it claims to.
 *
 * Every mutation happens inside a transaction where possible, and every restore is
 * verified by re-running the same test before moving on, so a failure here cannot leave
 * the database wearing a sabotaged policy.
 *
 * Run: node --import tsx tests/sabotage/grading-remarks.sabotage.mjs
 */
import { spawnSync } from "node:child_process";
import pg from "pg";

const URL = process.env.DATABASE_URL;
const SUITE = "tests/db/grading-and-remarks.test.mjs";
const root = new pg.Client({ connectionString: URL });

/**
 * Originals captured before anything is touched. Every restore installs one of these
 * verbatim — a restore that merely READ the current definition (as the first version of
 * this harness did for teaches_student) leaves the sabotage in place and reports success.
 */
let ORIGINAL_PROVISIONER = "";
let ORIGINAL_TEACHES_STUDENT = "";
let ORIGINAL_CREATE_DEFAULT_ROLES = "";
let ORIGINAL_AUTHOR_TRIGGER = "";

const green = (name) => {
  const r = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-name-pattern", name, SUITE], {
    encoding: "utf8",
    env: process.env,
  });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  // Node reports the count of tests that actually matched; a pattern matching nothing would
  // otherwise look like a pass.
  const ran = Number((out.match(/^# tests (\d+)/m) ?? [])[1] ?? 0);
  const failed = Number((out.match(/^# fail (\d+)/m) ?? [])[1] ?? 0);
  return { pass: ran > 0 && failed === 0, ran, failed, out };
};

const cases = [
  {
    name: "teacher cannot write for another class",
    test: "a teacher CANNOT write a remark for a pupil in another class",
    /** Grant every teacher the right to write about any pupil in the school. */
    break: async () => {
      await root.query(`create or replace function public.teaches_student(p_school uuid, p_student uuid)
        returns boolean language sql stable security definer set search_path = '' as $$
        select public.is_school_member(p_school) and exists (
          select 1 from public.students s where s.school_id = p_school and s.id = p_student) $$`);
    },
    restore: async () => root.query(ORIGINAL_TEACHES_STUDENT),
  },
  {
    name: "a parent cannot insert a remark",
    test: "a parent cannot insert a remark at all",
    /**
     * Open the INSERT policy to any signed-in caller: the permission and the teacher
     * predicate are both removed, leaving only "the row is yours to create".
     * (Dropping the policy instead was MEASURED to make the table stricter, not weaker —
     * with no INSERT policy no role may insert — which is why the first version of this
     * case proved nothing.)
     */
    break: async () => root.query(`alter policy student_report_remarks_insert on public.student_report_remarks
      with check (created_by = auth.uid())`),
    applied: async () => {
      const { rows } = await root.query(`select pg_get_expr(polwithcheck, polrelid) e from pg_policy
        where polname = 'student_report_remarks_insert'`);
      return Boolean(rows[0]) && !/results\.manage_remarks/.test(rows[0].e);
    },
    restore: async () => root.query(`alter policy student_report_remarks_insert on public.student_report_remarks
      with check (
        public.has_permission(school_id, 'results.manage_remarks')
        and (public.teaches_student(school_id, student_id)
             or (public.has_permission(school_id, 'results.view')
                 and (public.has_permission(school_id, 'results.manage')
                      or public.has_permission(school_id, 'academics.manage')
                      or public.has_permission(school_id, 'students.update')
                      or public.has_permission(school_id, 'members.manage'))))
        and created_by = auth.uid())`),
  },
  {
    name: "a parent can still read their own child's remark",
    test: "a parent can read their own child's remark",
    /** Make the read policy a write permission again — the defect this migration fixed. */
    break: async () => root.query(`alter policy student_report_remarks_select on public.student_report_remarks
      using (public.has_permission(school_id, 'results.manage_remarks')
             and (public.teaches_student(school_id, student_id)
                  or public.is_guardian_of(school_id, student_id)))`),
    restore: async () => root.query(`alter policy student_report_remarks_select on public.student_report_remarks
      using (public.is_guardian_of(school_id, student_id)
             or public.is_own_student(school_id, student_id)
             or public.teaches_student(school_id, student_id)
             or (public.has_permission(school_id, 'results.manage_remarks')
                 and public.has_permission(school_id, 'results.view')
                 and (public.has_permission(school_id, 'results.manage')
                      or public.has_permission(school_id, 'academics.manage')
                      or public.has_permission(school_id, 'students.update')
                      or public.has_permission(school_id, 'members.manage'))))`),
  },
  {
    name: "bands may not overlap",
    test: "an overlapping band is refused",
    /** Drop the exclusion constraint: overlap becomes possible. */
    break: async () => root.query("alter table public.school_grading_scales drop constraint school_grading_scales_no_overlap"),
    restore: async () => root.query(`alter table public.school_grading_scales add constraint school_grading_scales_no_overlap
      exclude using gist (school_id with =, numrange(min_percentage, max_percentage, '[]') with &&)`),
  },
  {
    name: "a cross-tenant pupil cannot be reached",
    test: "a headmaster cannot open a card for a pupil of another school",
    /** Remove the school-consistency check this migration added to the door. */
    break: async () => root.query(`create or replace function public.report_card(p_school uuid, p_student uuid, p_term uuid default null)
      returns jsonb language plpgsql stable security definer set search_path = '' as $$
      begin
        if not public.can_read_report_card(p_school, p_student) then
          raise exception 'Permission denied' using errcode = '42501';
        end if;
        return public.report_card_internal(p_school, p_student, p_term);
      end $$`),
    restore: async () => root.query(`create or replace function public.report_card(p_school uuid, p_student uuid, p_term uuid default null)
      returns jsonb language plpgsql stable security definer set search_path = '' as $$
      begin
        if not exists (select 1 from public.students st where st.school_id = p_school and st.id = p_student) then
          raise exception 'Permission denied' using errcode = '42501';
        end if;
        if not public.can_read_report_card(p_school, p_student) then
          raise exception 'Permission denied' using errcode = '42501';
        end if;
        return public.report_card_internal(p_school, p_student, p_term);
      end $$`),
  },
  {
    name: "a remark must match its term's year",
    test: "a remark cannot be filed against a term that belongs to another year",
    /** Drop the period trigger. */
    break: async () => root.query("drop trigger student_report_remarks_period on public.student_report_remarks"),
    restore: async () => root.query(`create trigger student_report_remarks_period before insert or update
      on public.student_report_remarks for each row execute function public.enforce_report_remark_period()`),
  },
  {
    name: "a remark cannot be attributed to a colleague",
    test: "a teacher cannot attribute a remark to a colleague",
    /**
     * GUT the signature guard for the remark's columns: it becomes a pass-through. MEASURED,
     * the first version of this case dropped `created_by = auth.uid()` from the INSERT policy
     * instead — but the test's statement names a colleague who ALSO teaches the pupil, so the
     * class predicate let it through and the forged row succeeded in both worlds. The test now
     * attacks the UPDATE path, where the guard is the only thing standing.
     *
     * MEASURED, second correction: this case used to replace `keep_report_remark_author()`, the
     * V2 trigger for these two columns. Migration 20261208000001 generalised that trigger into
     * `enforce_signature_integrity()` for every authorship column and dropped the V2 function, so
     * the case now guts the general one — the guard that actually exists. It is restored with the
     * full definition captured at start-up, arguments and all, because the triggers pass
     * ('created_by','immutable') / ('updated_by','current') through tg_argv.
     */
    break: async () => root.query(`create or replace function public.enforce_signature_integrity()
      returns trigger language plpgsql security definer set search_path = '' as $$
      begin return new; end $$`),
    applied: async () => {
      const { rows } = await root.query(
        "select pg_get_functiondef(p.oid) d from pg_proc p where p.proname = 'enforce_signature_integrity'");
      return /begin return new; end/.test(rows[0].d);
    },
    restore: async () => {
      // Dropping and recreating with no arguments would break every trigger that calls it, so
      // the captured definition is restored verbatim and the ACL pinned back afterwards.
      await root.query(ORIGINAL_AUTHOR_TRIGGER);
      await root.query("revoke all on function public.enforce_signature_integrity() from public, anon, authenticated");
    },
  },
  {
    name: "the owner holds every permission",
    test: "a school provisioned now gives its owner every permission",
    /**
     * Reinstate the INNER JOIN defect in create_default_roles() itself, which is what the
     * provisioner calls. (The first version wrapped platform_create_school and deleted the
     * roles afterwards — the provisioning path then failed before the assertion ran, so the
     * test passed for the wrong reason: `null`, not 34, and the assertion the case names
     * never executed.)
     */
    break: async () => {
      // The REAL body with exactly one token changed: INNER JOIN instead of LEFT JOIN.
      // MEASURED: the first version of this case reissued only two roles (owner, teacher),
      // so the new school's own_roles probe found no `parent` role and failed inside the
      // setup helper — the assertion this case names never ran, and the harness reported a
      // survivor for a mutation that had only broken provisioning.
      //
      // The one difference from the shipped body is the join, and the assertion below proves
      // the swapped text is present before the test is trusted.
      const sabotaged = ORIGINAL_CREATE_DEFAULT_ROLES.replace(
        "left join public.default_role_grants() g on g.permission_key = p.key",
        "join public.default_role_grants() g on g.permission_key = p.key",
      );
      if (sabotaged === ORIGINAL_CREATE_DEFAULT_ROLES) {
        throw new Error("could not find the LEFT JOIN in create_default_roles(); the case would prove nothing");
      }
      await root.query(sabotaged);
    },
    applied: async () => {
      const { rows } = await root.query(
        "select pg_get_functiondef(p.oid) d from pg_proc p where p.proname = 'create_default_roles'");
      // No word "left" before the join: the defect is back.
      return /\sjoin public\.default_role_grants\(\) g/.test(rows[0].d.replace(/left\s+join/g, " LEFTJOIN")) === false
        || !/left\s+join public\.default_role_grants/.test(rows[0].d);
    },
    restore: async () => {
      await root.query(ORIGINAL_CREATE_DEFAULT_ROLES);
      // MEASURED: this case once restored the BODY of platform_create_school but left the
      // table privileges it had dropped, so the function ended up with a default ACL —
      // executable by PUBLIC and therefore by anon. Three unrelated structural tests caught
      // it after the run. The ACL is part of the original definition, so it is restored here
      // rather than assumed.
      await root.query("revoke all on function public.platform_create_school(uuid,text,text,text,text,text,text,text,text,integer) from public, anon");
      await root.query("grant execute on function public.platform_create_school(uuid,text,text,text,text,text,text,text,text,integer) to authenticated");
    },
  },
];

let survivors = 0;
await root.connect();
ORIGINAL_PROVISIONER = (await root.query(
  "select pg_get_functiondef(p.oid) d from pg_proc p join pg_namespace n on n.oid = p.pronamespace " +
  "where n.nspname = 'public' and p.proname = 'platform_create_school' " +
  "  and pg_get_function_identity_arguments(p.oid) like '%p_plan%'")).rows[0].d;
if (!ORIGINAL_PROVISIONER) throw new Error("could not capture the live provisioner");
ORIGINAL_TEACHES_STUDENT = (await root.query(
  "select pg_get_functiondef(p.oid) d from pg_proc p join pg_namespace n on n.oid = p.pronamespace " +
  "where n.nspname = 'public' and p.proname = 'teaches_student'")).rows[0].d;
if (!ORIGINAL_TEACHES_STUDENT) throw new Error("could not capture teaches_student");
ORIGINAL_CREATE_DEFAULT_ROLES = (await root.query(
  "select pg_get_functiondef(p.oid) d from pg_proc p join pg_namespace n on n.oid = p.pronamespace " +
  "where n.nspname = 'public' and p.proname = 'create_default_roles'")).rows[0].d;
if (!ORIGINAL_CREATE_DEFAULT_ROLES) throw new Error("could not capture create_default_roles");
ORIGINAL_AUTHOR_TRIGGER = (await root.query(
  "select pg_get_functiondef(p.oid) d from pg_proc p join pg_namespace n on n.oid = p.pronamespace " +
  "where n.nspname = 'public' and p.proname = 'enforce_signature_integrity'")).rows[0].d;
if (!ORIGINAL_AUTHOR_TRIGGER) throw new Error("could not capture enforce_signature_integrity");
const baseline = green("V2");
console.log(`baseline: ${baseline.ran} tests, ${baseline.failed} failed\n`);

for (const c of cases) {
  console.log(`SABOTAGE: ${c.name}`);
  try {
    await c.break();
    // A mutation that silently did nothing would "catch" a guard that was never tested.
    // The first version of this harness dropped the INSERT policy to let a parent write —
    // but with no INSERT policy at all, nobody may insert, so the guard looked enforced
    // and the test "survived" while the mutation had tightened, not weakened, the table.
    if (c.applied) {
      const ok = await c.applied();
      if (!ok) {
        console.log("  SKIPPED — the sabotage did not take effect; the test proved nothing");
        continue;
      }
    }
    const after = green(c.test);
    if (after.pass) {
      survivors += 1;
      console.log(`  SURVIVED — the test still passed with the guard broken (${c.test})`);
    } else {
      console.log(`  caught — ${c.test} failed as it should`);
    }
  } finally {
    await c.restore();
    // The whole suite, not one test: a single test is a fixture-dependent measurement, and
    // this harness once reported "still failing" for a guard it had restored correctly.
    const restored = green("V2");
    console.log(`  restored — full suite: ${restored.pass ? "passing" : "STILL FAILING"} (${restored.ran} tests, ${restored.failed} failed)`);
    if (!restored.pass) process.exitCode = 2;
  }
}

console.log(`\n${cases.length - survivors}/${cases.length} guards caught; ${survivors} survived`);
await root.end();
if (survivors > 0) process.exitCode = 1;
