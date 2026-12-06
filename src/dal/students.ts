import "server-only";
import { can, type SchoolCtx } from "@/lib/context";
import {assertStudentOperation} from "@/lib/student-authorization";
import { likePattern, one, rows, withUser, type Db } from "@/lib/db";
import { PAGE_SIZE } from "@/lib/validation";
import { redirect } from "next/navigation";
import { currentYearId } from "./academics";
import { isUuid } from "./guard";

export type StudentRow = {
  id: string; admission_number: string; first_name: string; middle_name: string | null; last_name: string;
  gender: string; status: string; date_of_birth: string; class_name: string | null; stream_name: string | null;
};
export const STUDENT_STATUSES = ["active", "suspended", "transferred", "graduated", "withdrawn", "archived"] as const;

const SORTS: Record<string, string> = {
  name: "lower(s.last_name), lower(s.first_name)",
  admission: "s.admission_number",
  class: "c.level_order nulls last, c.name",
  status: "s.status",
};

const requireStudentAccess=(ctx:SchoolCtx)=>assertStudentOperation(ctx,"view");

const BASE_FROM = `
  from public.students s
  left join public.academic_years ay on ay.school_id = s.school_id and ay.is_current
  left join public.student_enrollments e on e.school_id = s.school_id and e.student_id = s.id and e.status = 'enrolled' and e.academic_year_id = ay.id
  left join public.classes c on c.school_id = e.school_id and c.id = e.class_id
  left join public.streams st on st.school_id = e.school_id and st.id = e.stream_id`;

export async function listStudents(ctx: SchoolCtx, f: { q?: string; status?: string; classId?: string; sort?: string; dir?: string; page: number }) {
  requireStudentAccess(ctx); // 🟢 Replaced manual redirect
  const where = ["s.school_id = $1"];
  const params: unknown[] = [ctx.schoolId];
  if (f.q) {
    params.push(likePattern(f.q));
    where.push(`(s.first_name || ' ' || coalesce(s.middle_name, '') || ' ' || s.last_name || ' ' || s.admission_number) ilike $${params.length}`);
  }
  if (f.status && (STUDENT_STATUSES as readonly string[]).includes(f.status)) {
    params.push(f.status);
    where.push(`s.status = $${params.length}`);
  }
  if (isUuid(f.classId)) {
    params.push(f.classId);
    where.push(`e.class_id = $${params.length}`);
  }
  // Section 3 F4: SORTS[req.sort] resolved through Object.prototype, so `?sort=toString`
  // interpolated `function toString() { [native code] }` into ORDER BY (Postgres 42601,
  // a 500 for a staff member's own list view). Only an own key may be ordered on, and
  // the map is frozen so a later edit cannot reintroduce a mutable lookup.
  const sortKey = Object.hasOwn(SORTS, f.sort ?? "") ? (f.sort as string) : "name";
  const order = `${SORTS[sortKey]}${f.dir === "desc" ? " desc" : ""}`;
  return withUser(ctx.userId, async (db) => {
    const total = (await one<{ n: number }>(db, `select count(*)::int as n ${BASE_FROM} where ${where.join(" and ")}`, params))?.n ?? 0;
    const list = await rows<StudentRow>(db,
      `select s.id, s.admission_number, s.first_name, s.middle_name, s.last_name, s.gender, s.status, s.date_of_birth,
              c.name as class_name, st.name as stream_name ${BASE_FROM}
       where ${where.join(" and ")} order by ${order}, s.id limit ${PAGE_SIZE} offset ${(f.page - 1) * PAGE_SIZE}`, params);
    const classes = await rows<{ id: string; name: string }>(db, "select id, name from public.classes where school_id = $1 order by level_order, name", [ctx.schoolId]);
    return { list, total, classes };
  });
}

export async function studentFormOptions(ctx: SchoolCtx) {
  assertStudentOperation(ctx,"create");
  return withUser(ctx.userId, async (db) => {
    const classes = await rows<{ id: string; name: string }>(db, "select id, name from public.classes where school_id = $1 order by level_order, name", [ctx.schoolId]);
    const streams = await rows<{ id: string; class_id: string; name: string }>(db, "select id, class_id, name from public.streams where school_id = $1 order by name", [ctx.schoolId]);
    const year = await one<{ id: string; name: string }>(db, "select id, name from public.academic_years where school_id = $1 and is_current", [ctx.schoolId]);
    return { classes, streams, year };
  });
}

export type NewStudent = {
  first_name: string; middle_name?: string; last_name: string; gender: "female" | "male"; date_of_birth: string;
  nationality?: string; address?: string; previous_school?: string;
  guardian_name?: string; guardian_phone?: string; guardian_email?: string; relationship?: string;
  class_id?: string; stream_id?: string;
};

export async function createStudent(ctx: SchoolCtx, d: NewStudent): Promise<string> {
  assertStudentOperation(ctx,"create");
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const stu = await one<{ id: string }>(db,
      `insert into public.students (school_id, first_name, middle_name, last_name, gender, date_of_birth, nationality, address, previous_school)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
      [s, d.first_name, d.middle_name ?? null, d.last_name, d.gender, d.date_of_birth, d.nationality ?? null, d.address ?? null, d.previous_school ?? null]);
    if (!stu) throw new Error("student not created");
    if (d.guardian_name) {
      const g = await one<{ id: string }>(db,
        "insert into public.guardians (school_id, full_name, phone, email) values ($1,$2,$3,$4) returning id",
        [s, d.guardian_name, d.guardian_phone ?? null, d.guardian_email ?? null]);
      await db.query(
        "insert into public.student_guardians (school_id, student_id, guardian_id, relationship, is_primary, is_fee_payer) values ($1,$2,$3,$4,true,true)",
        [s, stu.id, g!.id, d.relationship ?? "guardian"]);
    }
    if (d.class_id) {
      const year = await currentYearId(db, s);
      if (!year) throw Object.assign(new Error("Set a current academic year before enrolling students in a class."), { code: "22023" });
      await db.query(
        "insert into public.student_enrollments (school_id, student_id, academic_year_id, class_id, stream_id) values ($1,$2,$3,$4,$5)",
        [s, stu.id, year, d.class_id, d.stream_id ?? null]);
    }
    return stu.id;
  });
}

export async function getStudent(ctx: SchoolCtx, id: string) {
  requireStudentAccess(ctx); // 🟢 Added check
  if (!isUuid(id)) return null;
  return withUser(ctx.userId, async (db) => {
    const student = await one<{
      id: string; admission_number: string; first_name: string; middle_name: string | null; last_name: string; gender: string;
      date_of_birth: string; status: string; admitted_on: string; nationality: string | null; address: string | null;
      previous_school: string | null; class_id: string | null; stream_id: string | null; class_name: string | null; stream_name: string | null;
    }>(db,
      `select s.id, s.admission_number, s.first_name, s.middle_name, s.last_name, s.gender, s.date_of_birth, s.status, s.admitted_on,
              s.nationality, s.address, s.previous_school, e.class_id, e.stream_id, c.name as class_name, st.name as stream_name ${BASE_FROM}
       where s.school_id = $1 and s.id = $2`, [ctx.schoolId, id]);
    return student;
  });
}

export async function studentGuardians(ctx: SchoolCtx, id: string) {
  assertStudentOperation(ctx,"guardians");
  return withUser(ctx.userId, (db) => rows<{
    id: string; full_name: string; phone: string | null; email: string | null; relationship: string; is_primary: boolean; is_fee_payer: boolean; portal: boolean; active: boolean;
  }>(db,
    `select g.id, g.full_name, g.phone, g.email, sg.relationship, sg.is_primary, sg.is_fee_payer, (g.user_id is not null) as portal, sg.active
     from public.student_guardians sg join public.guardians g on g.school_id = sg.school_id and g.id = sg.guardian_id
     where sg.school_id = $1 and sg.student_id = $2 order by sg.is_primary desc, g.full_name`, [ctx.schoolId, id]));
}

export async function studentAttendance(ctx: SchoolCtx, id: string) {
  assertStudentOperation(ctx,"attendance");
  return withUser(ctx.userId, async (db) => {
    const summary = await rows<{ status: string; n: number }>(db,
      `select r.status, count(*)::int as n from public.attendance_records r
       join public.attendance_sessions a on a.school_id = r.school_id and a.id = r.session_id
       where r.school_id = $1 and r.student_id = $2 and a.attendance_date >= (current_date - 90) group by r.status`, [ctx.schoolId, id]);
    const recent = await rows<{ id: string; attendance_date: string; status: string; note: string | null; corrected: boolean }>(db,
      `select r.id, a.attendance_date, r.status, r.note,
              exists (select 1 from public.attendance_corrections k where k.school_id = r.school_id and k.record_id = r.id) as corrected
       from public.attendance_records r join public.attendance_sessions a on a.school_id = r.school_id and a.id = r.session_id
       where r.school_id = $1 and r.student_id = $2 order by a.attendance_date desc limit 30`, [ctx.schoolId, id]);
    return { summary, recent };
  });
}

export async function studentHistory(ctx: SchoolCtx, id: string) {
  requireStudentAccess(ctx); // 🟢 Added check
  return withUser(ctx.userId, async (db) => {
    const enrollments = await rows<{ id: string; year_name: string; class_name: string; stream_name: string | null; status: string; enrolled_on: string; ended_on: string | null }>(db,
      `select e.id, y.name as year_name, c.name as class_name, st.name as stream_name, e.status, e.enrolled_on, e.ended_on
       from public.student_enrollments e
       join public.academic_years y on y.school_id = e.school_id and y.id = e.academic_year_id
       join public.classes c on c.school_id = e.school_id and c.id = e.class_id
       left join public.streams st on st.school_id = e.school_id and st.id = e.stream_id
       where e.school_id = $1 and e.student_id = $2 order by e.enrolled_on desc`, [ctx.schoolId, id]);
    const events = can(ctx, "audit.view")
      ? await rows<{ id: string; action: string; entity_type: string; created_at: Date; changed: string[] | null }>(db,
          `select id, action, entity_type, created_at, metadata -> 'changed_columns' as changed from public.audit_logs
           where school_id = $1 and entity_id = $2 order by created_at desc limit 25`, [ctx.schoolId, id])
      : [];
    return { enrollments, events };
  });
}

export async function studentDocuments(ctx: SchoolCtx, id: string) {
  assertStudentOperation(ctx,"documents");
  return withUser(ctx.userId, (db) => rows<{ id: string; doc_type: string; file_name: string; mime_type: string; size_bytes: number; created_at: Date }>(db,
    "select id, doc_type, file_name, mime_type, size_bytes, created_at from public.student_documents where school_id = $1 and student_id = $2 order by created_at desc", [ctx.schoolId, id]));
}

export async function updateStudentStatus(db: Db, _schoolId: string, id: string, status: string): Promise<void> {
  await db.query("select public.set_student_status($1,$2)", [id, status]);
}