import "server-only";
import { can, type SchoolCtx } from "@/lib/context";
import { one, withUser, type Db } from "@/lib/db";
import { isUuid, need } from "./guard";

/**
 * Report cards (FI-02).
 *
 * The report itself — the per-subject lines, the class-scoped competition ranking and the
 * ties-share-a-place property (S6-13) — is computed by `report_card()` in SQL, and that function
 * is the boundary, not this file. There are deliberately two gated entry points:
 *
 *   report_card()               pupils, guardians, and staff with a school-wide results remit
 *   report_card_for_teacher()   a teacher, for a pupil enrolled in a class they are assigned to
 *
 * A teacher holds `results.view` (measured: they must, to enter and read marks), so the old guard
 * let any teacher read any pupil in the school. That is a Section 6 cross-class leak. It is fixed
 * at the function boundary in 20261206000001_report_card_boundary.sql rather than here, because
 * a check in this file protects only the routes that remember to call this file.
 *
 * MEASURED against the live database (disposable fixture, tagged transaction, rolled back):
 *
 *   owner     -> report_card(own pupil)              ok
 *   teacher   -> report_card(own class pupil)        42501
 *   teacher   -> report_card(other class pupil)      42501
 *   parent    -> report_card(own child)              ok
 *   parent    -> report_card(someone else's child)   42501
 *   stranger  -> report_card(any pupil)              42501
 *   teacher   -> report_card_for_teacher(assigned)   ok
 *   teacher   -> report_card_for_teacher(not theirs) 42501
 *   owner     -> report_card_for_teacher(any)        42501
 *   owner     -> report_card_internal(any)           42501
 *
 * The function returns a JSON shape that has no grade scale and no teacher remark in it, because
 * the schema has neither: there is no grade/remark/scale table, `exam_results` is
 * (marks, is_current, entered_by, entered_at) and nothing else. Inventing storage for a teacher's
 * remark so the card could show one would be a new table and a new write path, not a report card.
 * The page therefore shows marks, the derived percentage and the position, and states plainly that
 * no remark was recorded instead of printing a blank column that implies one was lost.
 */

export type ReportCardSubject = {
  subject: string;
  marks: number;
  max_marks: number;
  percentage: number;
  /**
   * The letter this line earns under the school's scale (V2), or null when the school has
   * no scale or the percentage falls outside every band. Null is honest: the card shows an
   * em dash rather than inventing a grade.
   */
  grade: string | null;
  /** Place within the pupil's own class, 1 + pupils strictly better. Ties share a place. */
  position_in_subject: number | null;
  cohort_size: number | null;
};
export type ReportCardOverall = {
  total_marks: number;
  max_marks: number;
  percentage: number;
  grade: string | null;
  rank: number | null;
  cohort_size: number | null;
} | null;

/** The teacher's remark for this pupil, year and term (V2), or null when none was written. */
export type ReportCardRemark = {
  text: string;
  updated_at: string;
  /**
   * The signing staff member's name, or "Staff member" when the author is not an active
   * staff member of this school — a remark must never be attributed to a parent by name.
   */
  author: string | null;
};

export type ReportCard = {
  /**
   * The pupil's identity. Built by SQL from the pupil row itself (not from a join on the
   * year's enrolment), so it is present whenever a card is returned. It is typed nullable
   * because the card renders a JSON document, and a null here must print a dash rather
   * than throw — a MEASURED crash when this was typed non-null and the join found nothing.
   */
  student: { id: string; name: string; admission_number: string; class_name: string | null } | null;
  subjects: ReportCardSubject[];
  overall: ReportCardOverall;
  remark: ReportCardRemark | null;
  /** The period the figures and the remark were computed for, named by the database. */
  period: { year: string | null; term: string | null };
  /** Whether a scale exists at all, and the bands themselves, so the page can label the column. */
  grade_scale: { configured: boolean; bands: { name: string; min: number; max: number; description: string | null }[] };
};

export type ReportCardSheet = {
  report: ReportCard;
  school: { name: string; address: string | null; region: string | null; phone: string | null; email: string | null };
  /** The reporting period, resolved in SQL from the same term the card was computed for. */
  period: { year: string; term: string | null };
};

/**
 * Why a card could not be produced. These are distinct outcomes, not one "error", because the
 * page must not collapse "this pupil does not exist in your school" into "you are not allowed to
 * see this pupil": the first is a 404, the second must not confirm the pupil exists at all.
 *
 * `EXISTS` means the pupil is in the caller's school but the caller has no claim on them — the
 * URL-tampering case in the brief (a parent editing the id to another family's child). That is a
 * 403. `NOT_FOUND` covers a pupil who is not in this school at all, including one belonging to
 * another tenant.
 */
export type ReportCardFailure = "NOT_FOUND" | "EXISTS";

/**
 * The boundary answers with SQLSTATE 42501 (`raise exception ... using errcode = '42501'`).
 * Distinguishing it from a connection failure matters: a 403 rendered as a 500 would page an
 * operator for a parent who mistyped a URL, and a 500 rendered as a 403 would hide a real outage.
 */
const PERMISSION_DENIED = "42501";

/**
 * Read one pupil's report card.
 *
 * Returns `null` when the card is not available to this caller, so the route can `notFound()`.
 * A refusal by the database is the authority: this function does not pre-empt it with a
 * hand-written permission test, because a second opinion in TypeScript that drifted from the SQL
 * would be worse than no opinion.
 */
export async function reportCard(ctx: SchoolCtx, studentId: string, termId?: string): Promise<ReportCardSheet | null> {
  const result = await loadReportCard(ctx, studentId, termId);
  return result.ok ? result.sheet : null;
}

/**
 * As `reportCard`, but keeps the reason. Used where the distinction changes the response: the
 * profile page gates its button on permissions, the card page needs to know whether to say
 * "not found" or "not yours".
 */
export async function loadReportCard(
  ctx: SchoolCtx,
  studentId: string,
  termId?: string,
): Promise<{ ok: true; sheet: ReportCardSheet } | { ok: false; reason: ReportCardFailure }> {
  // A malformed id cannot be a pupil; asking the database would be a wasted round trip and would
  // raise 22P02 (invalid input syntax for uuid) rather than a clean "not found".
  if (!isUuid(studentId)) return { ok: false, reason: "NOT_FOUND" };
  if (termId !== undefined && !isUuid(termId)) return { ok: false, reason: "NOT_FOUND" };

  return withUser(ctx.userId, async (db) => {
    // The report function signals a refusal with `raise exception` (42501), which aborts the
    // surrounding transaction. Everything after a refusal — in particular the question "is this
    // pupil visible to you at all", which decides 403 vs 404 — would then fail with 25P02
    // ("current transaction is aborted") and the page would 500 instead of refusing cleanly.
    // MEASURED before this savepoint: a parent opening another family's child logged
    // `25P02 ... inside report_card` and an unhandled `Forbidden`, i.e. a server error where the
    // brief asks for a refusal. The savepoint makes the refusal leave no trace.
    await db.query("savepoint report_card_call");
    const report = await fetchReport(db, ctx, studentId, termId);
    if (report !== FORBIDDEN) await db.query("release savepoint report_card_call");
    if (report === FORBIDDEN) {
      // Distinguish "not yours" from "not here" for the response. A caller with no claim on this
      // school sees "not found", so whether a given pupil id exists elsewhere is not theirs to
      // learn; a member of the school who is refused gets the honest 403.
      await db.query("rollback to savepoint report_card_call");
      const exists = await visibleToCaller(db, studentId);
      return { ok: false, reason: exists ? "EXISTS" : "NOT_FOUND" };
    }
    if (!report) return { ok: false, reason: "NOT_FOUND" };

    const school = await one<{ name: string; address: string | null; region: string | null; phone: string | null; email: string | null }>(
      db, "select name, address, region, phone, email from public.schools where id = $1", [ctx.schoolId]);
    if (!school) return { ok: false, reason: "NOT_FOUND" };

    return { ok: true, sheet: { report, school, period: await resolvePeriod(db, ctx, termId) } };
  });
}

/**
 * The school-wide remit that, together with `results.view`, makes a caller a reader of any pupil's
 * card in the school. It is the same list the SQL guard demands, and the pairing is the whole point:
 *
 * MEASURED on a freshly provisioned school, the permissions each role actually holds:
 *
 *   role              results.view   academies.manage*  students.update  members.manage
 *   school_owner          yes             yes                yes             yes
 *   headmaster            yes             yes                yes             yes
 *   academic_officer      yes             yes                —               —
 *   school_admin          no              yes                yes             yes
 *   teacher               yes             —                  —               —
 *
 * Only `teacher` holds `results.view` without one of the four, which is why `results.view` alone
 * cannot be the test: every teacher would read every pupil (the Section 6 cross-class leak).
 * `school_admin` holds the remit but not `results.view`, and is therefore not a results reader —
 * which is also how the old guard treated them, so this is not a regression.
 *
 * (*`academics.manage`.)
 */
export const STAFF_RESULTS_REMIT = ["results.manage", "academics.manage", "students.update", "members.manage"] as const;

/**
 * Should the "View report card" action be offered for this pupil?
 *
 * Answered per pupil rather than per permission, so the button is never an invitation to a refusal:
 * staff with a school-wide remit and the pupil's own family are offered it outright, and a teacher is
 * offered it only when `teaches_student()` says the pupil is in a class they are assigned to.
 */
export async function canOpenReportCard(ctx: SchoolCtx, studentId: string, isFamily: boolean): Promise<boolean> {
  // Mirrors the SQL guard arm for arm, so a button is never drawn where the function would refuse.
  //
  // MEASURED (browser acceptance, report-card.spec.ts:112): this used to fall through to
  // `teaches_student()` for ANY caller holding the `teacher` role. A staff member who both teaches
  // and holds a school-wide grant — the fixture's academic officer — then asked the TEACHER door
  // about a pupil in their own class, while `fetchReport()` above deliberately sends them through
  // the SCHOOL-WIDE door. The two disagreed, and the button vanished for a pupil whose card they
  // could open. The predicate is now the same one the read path uses: a school-wide caller is
  // offered the card outright, because that is the door the click will take.
  if (isFamily) return true;
  const schoolWide = can(ctx, "results.view") && can(ctx, STAFF_RESULTS_REMIT);
  if (schoolWide) return true;
  if (!ctx.roles.includes("teacher") || !isUuid(studentId)) return false;
  return withUser(ctx.userId, async (db) => {
    const row = await one<{ v: boolean }>(db, "select public.teaches_student($1,$2) as v", [ctx.schoolId, studentId]);
    return row?.v ?? false;
  });
}

const FORBIDDEN = Symbol("forbidden");

async function fetchReport(db: Db, ctx: SchoolCtx, studentId: string, termId?: string): Promise<ReportCard | typeof FORBIDDEN | null> {
  // A teacher reaches a pupil only through `teaches_student()`, which is the audited predicate
  // (active membership + role teacher + a teacher_assignment matching the pupil's enrolment in
  // the same year, and an enrolment status that still counts). Every other caller goes through
  // report_card() and its own school-wide guard. Choosing the door from the caller's roles rather
  // than trying one and falling back to the other keeps a refusal a refusal: falling back would
  // let a wrong-role call succeed by accident.
  // A caller with the school-wide remit uses the school-wide door even if they also teach: a
  // headmaster who takes one class must not be narrowed to that class. Keying this off
  // `results.manage` would narrow everyone, because no built-in role holds it (measured).
  const schoolWide = can(ctx, "results.view") && can(ctx, STAFF_RESULTS_REMIT);
  const teacherDoor = !schoolWide && ctx.roles.includes("teacher");
  const sql = teacherDoor
    ? "select public.report_card_for_teacher($1,$2,$3) as r"
    : "select public.report_card($1,$2,$3) as r";
  try {
    const row = await one<{ r: ReportCard | null }>(db, sql, [ctx.schoolId, studentId, termId ?? null]);
    return row?.r ?? null;
  } catch (error) {
    if ((error as { code?: string }).code === PERMISSION_DENIED) return FORBIDDEN;
    throw error;
  }
}

/**
 * Can the caller see this pupil row at all? Only asked after the report function has refused, to
 * separate a 403 from a 404.
 *
 * It is a plain `students` read under the caller's own RLS, not a definer function: if RLS lets
 * the caller see the row, the pupil is in a school they belong to, which is exactly the question.
 * A parent looking at another family's child gets no row — correct, since the honest answer to them
 * is "not found", not confirmation that the id is real.
 */
async function visibleToCaller(db: Db, studentId: string): Promise<boolean> {
  return (await one<{ id: string }>(db, "select id from public.students where id = $1", [studentId])) !== null;
}

/**
 * The reporting period shown in the header. Resolved with the same rule the report used: the named
 * term's year, else the current year and its current term — so the label cannot claim "Term 2"
 * over marks that came from a whole-year query (that happens when the caller passes no term).
 */
async function resolvePeriod(db: Db, ctx: SchoolCtx, termId?: string): Promise<{ year: string; term: string | null }> {
  const row = await one<{ year: string; term: string | null }>(db,
    `select y.name as year,
            (select t.name from public.terms t
              where t.school_id = y.school_id
                and t.academic_year_id = y.id
                and ($2::uuid is null or t.id = $2::uuid)
                and ($2::uuid is not null or t.is_current)
              order by t.term_number
              limit 1) as term
       from public.academic_years y
      where y.school_id = $1
        and (case when $2::uuid is null then y.is_current
                  else y.id = (select t2.academic_year_id from public.terms t2
                                where t2.school_id = $1 and t2.id = $2::uuid) end)
      limit 1`,
    [ctx.schoolId, termId ?? null]);
  return row ?? { year: "—", term: null };
}
