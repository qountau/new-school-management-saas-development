import "server-only";
import { can, type SchoolCtx } from "@/lib/context";
import { one, rows, withUser } from "@/lib/db";
import { examWorkload } from "./exams";

type Db = Parameters<Parameters<typeof withUser>[1]>[0];

export type Snapshot = {
  students: number | null;
  staff: number | null;
  attendanceToday: { attended: number; total: number } | null;
  classesPending: { id: string; name: string }[] | null;
  outstanding: string | null;
  overdueCount: number | null;
  collectedRatio: { collected: string; invoiced: string } | null;
  admissions: { label: string; value: number }[] | null;
  byClass: { label: string; value: number }[] | null;
  noGuardian: number | null;
};

async function snapshotIn(db: Db, ctx: SchoolCtx, today: string): Promise<Snapshot> {
  const s = ctx.schoolId;
  const snap: Snapshot = { students: null, staff: null, attendanceToday: null, classesPending: null, outstanding: null, overdueCount: null, collectedRatio: null, admissions: null, byClass: null, noGuardian: null };
  if (can(ctx, "students.view")) {
    // Finding S6-11: this card is labelled "Enrolled students" but counted every ACTIVE student,
    // while the "Enrolment by class" chart beside it counts current-year ENROLLED rows. MEASURED on
    // a school with 10 active students and 6 currently enrolled: the card said 10 and the chart
    // totalled 6, on one screen. It now counts what the label says, with the same definition of
    // "currently enrolled" the chart uses, so the two agree by construction.
    snap.students = (await one<{ n: number }>(db,
      `select count(distinct e.student_id)::int as n from public.student_enrollments e
         join public.academic_years y on y.school_id = e.school_id and y.id = e.academic_year_id and y.is_current
        where e.school_id = $1 and e.status = 'enrolled'`, [s]))?.n ?? 0;
    snap.noGuardian = (await one<{ n: number }>(db,
      "select count(*)::int as n from public.students st where st.school_id = $1 and st.status = 'active' and not exists (select 1 from public.student_guardians sg where sg.school_id = st.school_id and sg.student_id = st.id)", [s]))?.n ?? 0;
    snap.admissions = (await rows<{ m: string; n: number }>(db,
      `select to_char(date_trunc('month', admitted_on), 'YYYY-MM') as m, count(*)::int as n from public.students
       where school_id = $1 and admitted_on >= date_trunc('month', $2::date) - interval '5 months' group by 1 order by 1`, [s, today]))
      .map((r) => ({ label: r.m, value: r.n }));
    snap.byClass = (await rows<{ name: string; n: number }>(db,
      `select c.name, count(*)::int as n from public.student_enrollments e join public.academic_years y on y.school_id = e.school_id and y.id = e.academic_year_id and y.is_current
       join public.classes c on c.school_id = e.school_id and c.id = e.class_id where e.school_id = $1 and e.status = 'enrolled' group by c.id order by c.level_order, c.name`, [s]))
      .map((r) => ({ label: r.name, value: r.n }));
  }
  if (can(ctx, "staff.view")) {
    snap.staff = (await one<{ n: number }>(db, "select count(*)::int as n from public.employees where school_id = $1 and status = 'active'", [s]))?.n ?? 0;
  }
  if (can(ctx, "attendance.view")) {
    snap.attendanceToday = await one<{ attended: number; total: number }>(db,
      `select count(*) filter (where r.status in ('present','late'))::int as attended, count(*)::int as total from public.attendance_sessions a
       join public.attendance_records r on r.school_id = a.school_id and r.session_id = a.id where a.school_id = $1 and a.attendance_date = $2`, [s, today]);
    snap.classesPending = await rows<{ id: string; name: string }>(db,
      `select c.id, c.name from public.classes c where c.school_id = $1 and exists (
         select 1 from public.student_enrollments e join public.academic_years y on y.school_id = e.school_id and y.id = e.academic_year_id and y.is_current
         where e.school_id = c.school_id and e.class_id = c.id and e.status = 'enrolled')
       and not exists (select 1 from public.attendance_sessions a where a.school_id = c.school_id and a.class_id = c.id and a.attendance_date = $2) order by c.level_order, c.name`, [s, today]);
  }
  if (can(ctx, "finance.view")) {
    const f = await one<{ outstanding: string; overdue: number; invoiced: string; collected: string }>(db,
      `select coalesce(sum(balance) filter (where status = 'issued'), 0)::text as outstanding, (count(*) filter (where payment_status = 'overdue'))::int as overdue,
              coalesce(sum(amount_due) filter (where status = 'issued'), 0)::text as invoiced, coalesce(sum(paid_amount) filter (where status = 'issued'), 0)::text as collected
       from public.invoice_balances where school_id = $1`, [s]);
    snap.outstanding = f?.outstanding ?? "0";
    snap.overdueCount = f?.overdue ?? 0;
    snap.collectedRatio = { collected: f?.collected ?? "0", invoiced: f?.invoiced ?? "0" };
  }
  return snap;
}

export async function dashboardSnapshot(ctx: SchoolCtx, today: string) {
  return withUser(ctx.userId, async (db) => {
    const snap = await snapshotIn(db, ctx, today);
    const activity = can(ctx, "audit.view")
      ? await rows<{ id: string; action: string; entity_type: string; created_at: Date; actor: string | null }>(db,
          `select a.id, a.action, a.entity_type, a.created_at, p.full_name as actor from public.audit_logs a left join public.profiles p on p.id = a.actor_user_id
           where a.school_id = $1 and a.entity_type not in ('school_settings') order by a.created_at desc limit 8`, [ctx.schoolId])
      : [];
    const year = await one<{ name: string }>(db, "select name from public.academic_years where school_id = $1 and is_current", [ctx.schoolId]);
    const term = await one<{ name: string }>(db, "select name from public.terms where school_id = $1 and is_current", [ctx.schoolId]);
    const exams = can(ctx, ["results.view", "results.approve"]) ? await examWorkload(db, ctx.schoolId) : null;
    return { snap, activity, year: year?.name ?? null, term: term?.name ?? null, exams };
  });
}

export async function teacherDashboard(ctx: SchoolCtx, today: string) {
  return withUser(ctx.userId, async (db) => {
    const me = await one<{ id: string }>(db, "select id from public.school_memberships where school_id = $1 and user_id = $2", [ctx.schoolId, ctx.userId]);
    const assignments = await rows<{ id: string; class_id: string; stream_id: string | null; class_name: string; stream_name: string | null; subject_name: string | null; is_class_teacher: boolean; taken: boolean; students: number }>(db,
      `select ta.id, ta.class_id, ta.stream_id, c.name as class_name, st.name as stream_name, sub.name as subject_name, ta.is_class_teacher,
              exists (select 1 from public.attendance_sessions a where a.school_id = ta.school_id and a.class_id = ta.class_id
                      and coalesce(a.stream_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce(ta.stream_id, '00000000-0000-0000-0000-000000000000'::uuid) and a.attendance_date = $3) as taken,
              (select count(*)::int from public.student_enrollments e where e.school_id = ta.school_id and e.academic_year_id = ta.academic_year_id and e.class_id = ta.class_id
                 and e.status = 'enrolled' and (ta.stream_id is null or e.stream_id = ta.stream_id)) as students
       from public.teacher_assignments ta join public.academic_years y on y.school_id = ta.school_id and y.id = ta.academic_year_id and y.is_current
       join public.classes c on c.school_id = ta.school_id and c.id = ta.class_id
       left join public.streams st on st.school_id = ta.school_id and st.id = ta.stream_id
       left join public.subjects sub on sub.school_id = ta.school_id and sub.id = ta.subject_id
       where ta.school_id = $1 and ta.membership_id = $2 order by c.level_order, c.name`, [ctx.schoolId, me?.id ?? null, today]);
    const exams = can(ctx, ["results.enter_marks", "results.view"]) ? await examWorkload(db, ctx.schoolId) : null;
    return { assignments, exams };
  });
}

export async function parentDashboard(ctx: SchoolCtx, today: string) {
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    
    // 🟢 FIXED: Strictly filter by the logged-in parent's email
    const children = await rows<{ id: string; first_name: string; last_name: string; admission_number: string; class_name: string | null; attended: number; total: number; balance: string; overdue: string }>(db,
      `select st.id, st.first_name, st.last_name, st.admission_number,
              (select c.name from public.student_enrollments e join public.classes c on c.school_id = e.school_id and c.id = e.class_id
                where e.school_id = st.school_id and e.student_id = st.id and e.status = 'enrolled' limit 1) as class_name,
              (select count(*) filter (where r.status in ('present','late'))::int from public.attendance_records r join public.attendance_sessions a on a.school_id = r.school_id and a.id = r.session_id
                where r.school_id = st.school_id and r.student_id = st.id and a.attendance_date >= ($2::date - 30)) as attended,
              (select count(*)::int from public.attendance_records r join public.attendance_sessions a on a.school_id = r.school_id and a.id = r.session_id
                where r.school_id = st.school_id and r.student_id = st.id and a.attendance_date >= ($2::date - 30)) as total,
              coalesce((select sum(b.balance) from public.invoice_balances b where b.school_id = st.school_id and b.student_id = st.id and b.status = 'issued'), 0)::text as balance,
              coalesce((select sum(b.balance) from public.invoice_balances b where b.school_id = st.school_id and b.student_id = st.id and b.payment_status = 'overdue'), 0)::text as overdue
       from public.students st 
       join public.student_guardians sg on sg.student_id = st.id and sg.school_id = st.school_id
       join public.guardians g on g.id = sg.guardian_id and g.school_id = st.school_id
       where st.school_id = $1 and g.email = $3 and sg.active
       order by st.first_name`, [s, today, ctx.email]);

    // 🟢 FIXED: Strictly filter payments by the logged-in parent's email
    const payments = await rows<{ id: string; receipt_number: string; amount: string; currency: string; received_on: string; first_name: string; status: string }>(db,
      `select p.id, r.receipt_number, p.amount::text, p.currency, p.received_on, st.first_name, p.status from public.payments p
       join public.receipts r on r.school_id = p.school_id and r.payment_id = p.id 
       join public.students st on st.school_id = p.school_id and st.id = p.student_id
       join public.student_guardians sg on sg.student_id = st.id and sg.school_id = st.school_id
       join public.guardians g on g.id = sg.guardian_id and g.school_id = st.school_id
       where p.school_id = $1 and g.email = $2 and sg.active
       order by p.received_on desc, p.created_at desc limit 5`, [s, ctx.email]);

    return { children, payments };
  });
}

export async function financeDashboard(ctx: SchoolCtx, today: string) {
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const top = await rows<{ student_id: string; first_name: string; last_name: string; balance: string; overdue: string }>(db,
      `select st.id as student_id, st.first_name, st.last_name, sum(b.balance)::text as balance, coalesce(sum(b.balance) filter (where b.payment_status = 'overdue'), 0)::text as overdue
       from public.invoice_balances b join public.students st on st.school_id = b.school_id and st.id = b.student_id
       where b.school_id = $1 and b.status = 'issued' group by st.id having sum(b.balance) > 0 order by sum(b.balance) filter (where b.payment_status = 'overdue') desc nulls last, sum(b.balance) desc limit 6`, [s]);
    const pendingStudents = (await one<{ n: number }>(db,
      `select count(*)::int as n from public.students st where st.school_id = $1 and st.status = 'active' and exists (
         select 1 from public.student_enrollments e where e.school_id = st.school_id and e.student_id = st.id and e.status = 'enrolled')
       and not exists (select 1 from public.invoices i where i.school_id = st.school_id and i.student_id = st.id and i.status = 'issued')`, [s]))?.n ?? 0;
    void today;
    return { top, pendingStudents };
  });
}