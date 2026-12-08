import "server-only";
import { can, type SchoolCtx } from "@/lib/context";
import { one, rows, withUser } from "@/lib/db";
import { currentYearId } from "./academics";
import { need, ZERO_UUID } from "./guard";

export const ATT_STATUSES = ["present", "absent", "late", "excused"] as const;
export type AttStatus = (typeof ATT_STATUSES)[number];

export async function attendanceOverview(ctx: SchoolCtx, today: string) {
  need(ctx, ["attendance.view", "attendance.record"]);
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const classes = await rows<{ id: string; name: string }>(db, "select id, name from public.classes where school_id = $1 order by level_order, name", [s]);
    const streams = await rows<{ id: string; class_id: string; name: string }>(db, "select id, class_id, name from public.streams where school_id = $1 order by name", [s]);
    if (!can(ctx, "attendance.view")) return { classes, streams, sessions: [], absent: [], frequent: [], trend: [] };
    const sessions = await rows<{ id: string; class_name: string; stream_name: string | null; present: number; late: number; absent: number; excused: number; total: number }>(db,
      `select a.id, c.name as class_name, st.name as stream_name,
        count(*) filter (where r.status = 'present')::int as present, count(*) filter (where r.status = 'late')::int as late,
        count(*) filter (where r.status = 'absent')::int as absent, count(*) filter (where r.status = 'excused')::int as excused, count(*)::int as total
       from public.attendance_sessions a
       join public.classes c on c.school_id = a.school_id and c.id = a.class_id
       left join public.streams st on st.school_id = a.school_id and st.id = a.stream_id
       join public.attendance_records r on r.school_id = a.school_id and r.session_id = a.id
       where a.school_id = $1 and a.attendance_date = $2 group by a.id, c.name, c.level_order, st.name order by c.level_order, c.name`, [s, today]);
    const absent = await rows<{ student_id: string; first_name: string; last_name: string; admission_number: string; class_name: string }>(db,
      `select s.id as student_id, s.first_name, s.last_name, s.admission_number, c.name as class_name
       from public.attendance_records r
       join public.attendance_sessions a on a.school_id = r.school_id and a.id = r.session_id
       join public.students s on s.school_id = r.school_id and s.id = r.student_id
       join public.classes c on c.school_id = a.school_id and c.id = a.class_id
       where r.school_id = $1 and a.attendance_date = $2 and r.status = 'absent' order by c.level_order, s.last_name limit 50`, [s, today]);
    const frequent = await rows<{ student_id: string; first_name: string; last_name: string; admission_number: string; absences: number }>(db,
      `select s.id as student_id, s.first_name, s.last_name, s.admission_number, count(*)::int as absences
       from public.attendance_records r
       join public.attendance_sessions a on a.school_id = r.school_id and a.id = r.session_id
       join public.students s on s.school_id = r.school_id and s.id = r.student_id
       where r.school_id = $1 and r.status = 'absent' and a.attendance_date >= ($2::date - 30) and s.status = 'active'
       group by s.id having count(*) >= 3 order by count(*) desc limit 10`, [s, today]);
    const trend = await attendanceTrend(ctx, today, 14);
    return { classes, streams, sessions, absent, frequent, trend };
  });
}

export async function attendanceTrend(ctx: SchoolCtx, today: string, days: number) {
  return withUser(ctx.userId, (db) => rows<{ d: string; attended: number; total: number }>(db,
    `select a.attendance_date as d, count(*) filter (where r.status in ('present','late'))::int as attended, count(*)::int as total
     from public.attendance_sessions a join public.attendance_records r on r.school_id = a.school_id and r.session_id = a.id
     where a.school_id = $1 and a.attendance_date between ($2::date - $3::int) and $2::date group by a.attendance_date order by a.attendance_date`,
    [ctx.schoolId, today, days]));
}

export async function roster(ctx: SchoolCtx, classId: string, streamId: string | null, date: string) {
  need(ctx, ["attendance.record", "attendance.view"]);
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const year = await currentYearId(db, s);
    const cls = await one<{ name: string }>(db, "select name from public.classes where school_id = $1 and id = $2", [s, classId]);
    if (!cls) return null;
    const stream = streamId ? await one<{ name: string }>(db, "select name from public.streams where school_id = $1 and class_id = $2 and id = $3", [s, classId, streamId]) : null;
    const students = await rows<{ id: string; first_name: string; middle_name: string | null; last_name: string; admission_number: string; status: string | null; record_id: string | null }>(db,
      `select st.id, st.first_name, st.middle_name, st.last_name, st.admission_number, r.status, r.id as record_id
       from public.student_enrollments e
       join public.students st on st.school_id = e.school_id and st.id = e.student_id
       left join public.attendance_sessions a on a.school_id = e.school_id and a.class_id = e.class_id
            and coalesce(a.stream_id, '${ZERO_UUID}'::uuid) = coalesce($3::uuid, '${ZERO_UUID}'::uuid) and a.attendance_date = $4
       left join public.attendance_records r on r.school_id = a.school_id and r.session_id = a.id and r.student_id = st.id
       where e.school_id = $1 and e.status = 'enrolled' and e.academic_year_id = $5 and e.class_id = $2
         and ($3::uuid is null or e.stream_id = $3::uuid) and st.status = 'active'
       order by lower(st.last_name), lower(st.first_name)`, [s, classId, streamId, date, year]);
    return { className: cls.name, streamName: stream?.name ?? null, students, submitted: students.some((x) => x.record_id !== null) };
  });
}

export type SaveAttendanceResult = { saved: number; skipped: number };

export async function saveAttendance(ctx: SchoolCtx, classId: string, streamId: string | null, date: string, entries: Record<string, AttStatus>, notes: Record<string, string> = {}): Promise<SaveAttendanceResult> {
  need(ctx, "attendance.record");
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const year = await currentYearId(db, s);
    // The posting form was built from a snapshot. Between rendering and submitting, an enrolment can
    // change (a transfer, a withdrawal, a late enrolment). The database refuses a mark that does not
    // match a current enrolment in this class (S6-12), so re-read the list here and drop the ids
    // that no longer qualify rather than writing them and failing the whole register.
    const allowed = await rows<{ id: string }>(db,
      `select e.student_id as id from public.student_enrollments e join public.students st on st.school_id = e.school_id and st.id = e.student_id
       where e.school_id = $1 and e.status = 'enrolled' and e.academic_year_id = $2 and e.class_id = $3
         and ($4::uuid is null or e.stream_id = $4::uuid) and st.status = 'active'`, [s, year, classId, streamId]);
    const allowedIds = new Set(allowed.map((a) => a.id));
    const submitted = Object.keys(entries).filter((id) => entries[id]);
    const ids = submitted.filter((id) => allowedIds.has(id));
    const skipped = submitted.length - ids.length;
    if (ids.length === 0) throw Object.assign(new Error("No students to record."), { code: "22023" });
    // A unique index guarantees one session per class/stream/day; a second submit fails with 23505.
    const sess = await one<{ id: string }>(db,
      "insert into public.attendance_sessions (school_id, class_id, stream_id, attendance_date) values ($1,$2,$3,$4) returning id", [s, classId, streamId, date]);
    for (const id of ids) {
      const note = notes[id]?.trim() || null;
      await db.query("insert into public.attendance_records (school_id, session_id, student_id, status, note) values ($1,$2,$3,$4,$5)", [s, sess!.id, id, entries[id], note]);
    }
    return { saved: ids.length, skipped };
  });
}

