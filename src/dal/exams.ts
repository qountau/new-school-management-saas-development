import "server-only";
import { can, type SchoolCtx } from "@/lib/context";
import { one, rows, withUser, type Db } from "@/lib/db";
import { need } from "./guard";
import { currentYearId } from "./academics";

export const EXAM_KINDS = ["cat", "midterm", "exam", "final"] as const;
export const EXAM_STATUSES = ["draft", "pending", "approved", "published"] as const;
export type ExamRow = {
  id: string; name: string; kind: string; held_on: string; max_marks: string; status: string;
  term_name: string | null; entered: number; students: number;
};
export type MarksRow = {
  student_id: string; admission_number: string; first_name: string; last_name: string; marks: string | null; result_id: string | null;
};

export async function examsOverview(ctx: SchoolCtx) {
  need(ctx, ["results.view", "results.enter_marks"]);
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const year = await currentYearId(db, s);
    const exams = await rows<ExamRow>(db,
      `select e.id, e.name, e.kind, e.held_on, e.max_marks::text, e.status, t.name as term_name,
              (select count(*)::int from public.exam_results r where r.school_id = e.school_id and r.exam_id = e.id and r.is_current) as entered,
              (select count(distinct r.student_id)::int from public.exam_results r where r.school_id = e.school_id and r.exam_id = e.id) as students
       from public.exams e left join public.terms t on t.school_id = e.school_id and t.id = e.term_id
       where e.school_id = $1 and e.academic_year_id = $2 order by e.held_on desc, e.created_at desc`,
      [s, year ?? "00000000-0000-0000-0000-000000000000"]);
    const subjects = await rows<{ id: string; name: string }>(db,
      `select sub.id, sub.name from public.subjects sub
       where sub.school_id = $1 order by lower(sub.name)`, [s]);
    return { year, exams, subjects };
  });
}

/** The mark-entry sheet for one exam and subject: every enrolled student of the
 *  exam's classes with their current marks (null = not yet entered). */
export async function marksSheet(ctx: SchoolCtx, examId: string, subjectId: string) {
  need(ctx, ["results.enter_marks", "results.view"]);
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const exam = await one<{ id: string; name: string; kind: string; held_on: string; max_marks: string; status: string }>(db,
      "select id, name, kind, held_on, max_marks::text, status from public.exams where school_id = $1 and id = $2", [s, examId]);
    if (!exam) return null;
    const subject = await one<{ id: string; name: string }>(db, "select id, name from public.subjects where school_id = $1 and id = $2", [s, subjectId]);
    if (!subject) return null;
    const students = await rows<MarksRow>(db,
      `select st.id as student_id, st.admission_number, st.first_name, st.last_name, r.marks::text, r.id as result_id
       from public.students st
       join public.student_enrollments e on e.school_id = st.school_id and e.student_id = st.id and e.status = 'enrolled'
       join public.academic_years y on y.school_id = e.school_id and y.id = e.academic_year_id and y.is_current
       join public.class_subjects cs on cs.school_id = e.school_id and cs.class_id = e.class_id and cs.subject_id = $2
       left join public.exam_results r on r.school_id = st.school_id and r.student_id = st.id and r.subject_id = $2
            and r.exam_id = $3 and r.is_current
       where st.school_id = $1 and st.status = 'active'
       order by lower(st.last_name), lower(st.first_name)`,
      [s, subjectId, examId]);
    return { exam, subject, students };
  });
}

export async function studentResults(ctx: SchoolCtx, studentId: string) {
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const exams = await rows<{ id: string; name: string; kind: string; held_on: string; status: string; max_marks: string; marks: string | null; subject: string | null; rank: number | null; cohort: number | null }>(db,
      `select e.id, e.name, e.kind, e.held_on, e.status, e.max_marks::text,
              r.marks::text, sub.name as subject,
              case when e.status = 'published' then
                (select count(*) + 1 from public.exam_results r2
                 where r2.school_id = r.school_id and r2.exam_id = e.id and r2.subject_id = r.subject_id and r2.is_current and r2.marks > r.marks)
              end as rank,
              case when e.status = 'published' then
                (select count(*) from public.exam_results r3
                 where r3.school_id = r.school_id and r3.exam_id = e.id and r3.subject_id = r.subject_id and r3.is_current)
              end as cohort
       from public.exams e
       left join public.exam_results r on r.school_id = e.school_id and r.exam_id = e.id and r.student_id = $2 and r.is_current
       left join public.subjects sub on sub.school_id = e.school_id and sub.id = r.subject_id
       where e.school_id = $1 and e.status = 'published' and r.id is not null
       order by e.held_on desc, lower(sub.name)`,
      [s, studentId]);
    return { exams };
  });
}

/** Pending-approval counters for the headmaster dashboard. */
export async function examWorkload(db: Db, schoolId: string): Promise<{ pending: number; draft: number; published: number }> {
  const r = await one<{ pending: number; draft: number; published: number }>(db,
    `select (count(*) filter (where status = 'pending'))::int as pending,
            (count(*) filter (where status = 'draft'))::int as draft,
            (count(*) filter (where status = 'published'))::int as published
     from public.exams where school_id = $1`, [schoolId]);
  return { pending: r?.pending ?? 0, draft: r?.draft ?? 0, published: r?.published ?? 0 };
}

export async function canViewResults(ctx: SchoolCtx): Promise<boolean> {
  return can(ctx, "results.view") || ctx.roles.includes("parent") || ctx.roles.includes("student");
}

