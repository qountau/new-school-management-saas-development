/* eslint-disable react-hooks/static-components -- role dashboards are chosen once per request and hold no state */
import { FinanceDashboard, HeadDashboard, OwnerDashboard, ParentDashboard, TeacherDashboard } from "@/components/dashboard/dashboards";
import { attendanceOverview, attendanceTrend } from "@/dal/attendance";
import { dashboardSnapshot, financeDashboard, parentDashboard, teacherDashboard } from "@/dal/dashboard";
import { financeOverview } from "@/dal/finance";
import { publishedAnnouncements } from "@/dal/communication";
import { can, dashboardKind, getT, requireSchool } from "@/lib/context";
import { todayIn } from "@/lib/format";
import { one, withUser } from "@/lib/db";
import Link from "next/link";
import { AlertCircle } from "lucide-react";

export default async function DashboardPage() {
  const ctx = await requireSchool();
  const t = await getT();
  const today = todayIn(ctx.settings.timezone);
  const kind = dashboardKind(ctx);

  // Fetch pending requests (RLS will safely return 0 if the user lacks permission)
  let pendingCount = 0;
  const res = await withUser(ctx.userId, (db) => 
    one<{ count: number }>(db, "select count(*)::int as count from public.staff_registration_requests where school_id = $1 and status = 'pending'", [ctx.schoolId])
  );
  pendingCount = res?.count ?? 0;

  const PendingAlert = () => {
    if (pendingCount === 0) return null;
    return (
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-amber-300 bg-amber-50 p-5 shadow-sm">
        <div className="flex items-center gap-3">
          <div className="grid size-10 place-items-center rounded-full bg-amber-200 text-amber-800">
            <AlertCircle className="size-5" />
          </div>
          <div>
            <h3 className="font-semibold text-amber-900">Pending Staff Requests</h3>
            <p className="text-sm text-amber-800">You have {pendingCount} staff member(s) waiting to join your school.</p>
          </div>
        </div>
        <Link href="/settings/staff-requests" className="btn bg-amber-800 text-white hover:bg-amber-900">
          Review Requests
        </Link>
      </div>
    );
  };

  if (kind === "parent") {
    const [d, ann] = await Promise.all([parentDashboard(ctx, today), publishedAnnouncements(ctx)]);
    return <ParentDashboard ctx={ctx} t={t} today={today} kids={d.children} payments={d.payments} announcements={ann.list} />;
  }
  if (kind === "teacher") {
    const d = await teacherDashboard(ctx, today);
    return <TeacherDashboard ctx={ctx} t={t} today={today} assignments={d.assignments} exams={d.exams} />;
  }
  if (kind === "finance") {
    const [f, extra] = await Promise.all([financeOverview(ctx, today), financeDashboard(ctx, today)]);
    return (
      <div>
        <PendingAlert />
        <FinanceDashboard ctx={ctx} t={t} today={today} ov={f.overview} monthly={f.monthly} recent={f.recent} top={extra.top} pendingStudents={extra.pendingStudents} />
      </div>
    );
  }

  const base = await dashboardSnapshot(ctx, today);
  const trend = can(ctx, "attendance.view") ? await attendanceTrend(ctx, today, 14) : [];
  
  if (kind === "owner") {
    const monthly = can(ctx, "finance.view") ? (await financeOverview(ctx, today)).monthly : [];
    return (
      <div>
        <PendingAlert />
        <OwnerDashboard ctx={ctx} t={t} today={today} snap={base.snap} year={base.year} term={base.term} activity={base.activity} trend={trend} monthly={monthly} />
      </div>
    );
  }
  
  const att = can(ctx, "attendance.view") ? await attendanceOverview(ctx, today) : null;
  return (
    <div>
      <PendingAlert />
      <HeadDashboard ctx={ctx} t={t} today={today} snap={base.snap} year={base.year} term={base.term} activity={base.activity} trend={trend} frequent={att?.frequent ?? []} exams={base.exams} />
    </div>
  );
}