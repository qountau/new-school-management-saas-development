import "server-only";
import type { SchoolCtx } from "@/lib/context";
import { one, rows, withUser, type Db } from "@/lib/db";
import { need } from "./guard";

export type Year = { id: string; name: string; starts_on: string; ends_on: string; is_current: boolean };
export type Term = { id: string; academic_year_id: string; name: string; term_number: number; starts_on: string; ends_on: string; is_current: boolean };
export type Klass = { id: string; name: string; level_group: string; level_order: number; stream_count: number; student_count: number; subject_count: number };
export type Stream = { id: string; class_id: string; name: string; capacity: number | null };
export type Subject = { id: string; name: string; code: string | null; class_count: number };
export type Assignment = { id: string; teacher: string | null; class_name: string; stream_name: string | null; subject_name: string | null; is_class_teacher: boolean };

export async function currentYearId(db: Db, schoolId: string): Promise<string | null> {
  return (await one<{ id: string }>(db, "select id from public.academic_years where school_id = $1 and is_current", [schoolId]))?.id ?? null;
}

export async function academicOverview(ctx: SchoolCtx) {
  need(ctx, "academics.view");
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const years = await rows<Year>(db, "select id, name, starts_on, ends_on, is_current from public.academic_years where school_id = $1 order by starts_on desc", [s]);
    const terms = await rows<Term>(db, "select id, academic_year_id, name, term_number, starts_on, ends_on, is_current from public.terms where school_id = $1 order by starts_on", [s]);
    const classes = await rows<Klass>(db, `
      select c.id, c.name, c.level_group, c.level_order,
        (select count(*)::int from public.streams st where st.school_id = c.school_id and st.class_id = c.id) as stream_count,
        (select count(*)::int from public.student_enrollments e join public.academic_years y on y.id = e.academic_year_id and y.school_id = e.school_id
           where e.school_id = c.school_id and e.class_id = c.id and e.status = 'enrolled' and y.is_current) as student_count,
        (select count(*)::int from public.class_subjects cs where cs.school_id = c.school_id and cs.class_id = c.id) as subject_count
      from public.classes c where c.school_id = $1 order by c.level_group desc, c.level_order, c.name`, [s]);
    const streams = await rows<Stream>(db, "select id, class_id, name, capacity from public.streams where school_id = $1 order by name", [s]);
    const subjects = await rows<Subject>(db, `
      select s.id, s.name, s.code, (select count(*)::int from public.class_subjects cs where cs.school_id = s.school_id and cs.subject_id = s.id) as class_count
      from public.subjects s where s.school_id = $1 order by lower(s.name)`, [s]);
    const assignments = await rows<Assignment>(db, `
      select ta.id, p.full_name as teacher, c.name as class_name, st.name as stream_name, sub.name as subject_name, ta.is_class_teacher
      from public.teacher_assignments ta
      join public.classes c on c.school_id = ta.school_id and c.id = ta.class_id
      join public.academic_years y on y.school_id = ta.school_id and y.id = ta.academic_year_id and y.is_current
      join public.school_memberships m on m.school_id = ta.school_id and m.id = ta.membership_id
      left join public.profiles p on p.id = m.user_id
      left join public.streams st on st.school_id = ta.school_id and st.id = ta.stream_id
      left join public.subjects sub on sub.school_id = ta.school_id and sub.id = ta.subject_id
      where ta.school_id = $1 order by c.level_order, c.name`, [s]);
    const teachers = ctx.perms.has("academics.manage")
      ? await rows<{ id: string; name: string }>(db, `
          select m.id, coalesce(nullif(p.full_name, ''), 'Member') as name
          from public.school_memberships m
          join public.profiles p on p.id = m.user_id
          where m.school_id = $1 and m.status = 'active'
            and exists (select 1 from public.membership_roles mr join public.roles r on r.id = mr.role_id and r.school_id = mr.school_id
                        where mr.membership_id = m.id and r.key in ('teacher', 'academic_officer', 'headmaster'))
          order by 2`, [s])
      : [];
    return { years, terms, classes, streams, subjects, assignments, teachers };
  });
}

export async function mutate<T>(ctx: SchoolCtx, perm: string, fn: (db: Db) => Promise<T>): Promise<T> {
  need(ctx, perm);
  return withUser(ctx.userId, fn);
}

