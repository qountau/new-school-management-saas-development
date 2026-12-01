import Link from "next/link";
import { CalendarCheck } from "lucide-react";
import { Avatar, EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { TrendChart } from "@/components/ui/charts";
import { attendanceOverview } from "@/dal/attendance";
import { can, getT, requireSchool } from "@/lib/context";
import { formatDate, formatNumber, formatPercent, shortDay, todayIn } from "@/lib/format";

export default async function AttendancePage() {
  const ctx = await requireSchool(["attendance.view", "attendance.record"]);
  const t = await getT();
  const today = todayIn(ctx.settings.timezone);
  const d = await attendanceOverview(ctx, today);
  const pts = d.trend.filter((x) => x.total > 0).map((x) => ({ label: shortDay(x.d, ctx.lang), value: Math.round((x.attended / x.total) * 100) }));

  return (
    <>
      <PageHeader title={t("att.title")} description={`${t("att.subtitle")} · ${formatDate(today, ctx.settings.dateFormat, ctx.lang)}`} />
      {can(ctx, "attendance.record") && (
        <Section title={t("att.take")} description={t("att.takeHint")} className="mb-6">
          {d.classes.length === 0 ? <EmptyState title={t("att.noClasses")} description={t("att.noClassesHint")} action={<Link className="btn btn-primary" href="/academics">{t("nav.academics")}</Link>} /> : (
            <form action="/attendance/take" method="get" className="grid gap-4 p-5 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_180px_auto] lg:items-end">
              <div><label className="label" htmlFor="class">{t("stu.class")}</label>
                <select id="class" name="class" required className="input"><option value="">{t("common.select")}</option>{d.classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
              <div><label className="label" htmlFor="stream">{t("stu.stream")}</label>
                <select id="stream" name="stream" className="input"><option value="">{t("att.wholeClass")}</option>{d.streams.map((s) => <option key={s.id} value={s.id}>{d.classes.find((c) => c.id === s.class_id)?.name} – {s.name}</option>)}</select>
                <p className="hint">{t("att.streamHint")}</p></div>
              <div><label className="label" htmlFor="date">{t("common.date")}</label><input id="date" name="date" type="date" required defaultValue={today} max={today} className="input" /></div>
              <button type="submit" className="btn btn-primary"><CalendarCheck className="size-4" aria-hidden />{t("att.open")}</button>
            </form>
          )}
        </Section>
      )}
      {can(ctx, "attendance.view") && (
        <div className="grid gap-6 lg:grid-cols-3">
          <Section title={t("att.todaySessions")} className="lg:col-span-2">
            {d.sessions.length === 0 ? <EmptyState title={t("att.noneToday")} description={t("att.noneTodayHint")} /> : (
              <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("stu.class")}</th><th className="right">{t("status.present")}</th><th className="right">{t("status.late")}</th><th className="right">{t("status.absent")}</th><th className="right">{t("status.excused")}</th><th className="right">{t("att.rate")}</th></tr></thead>
                <tbody>{d.sessions.map((s) => (
                  <tr key={s.id}><td data-label={t("stu.class")} className="font-medium">{s.class_name}{s.stream_name ? ` ${s.stream_name}` : ""}</td>
                    <td data-label={t("status.present")} className="right num">{formatNumber(s.present, ctx.lang)}</td><td data-label={t("status.late")} className="right num">{s.late}</td>
                    <td data-label={t("status.absent")} className="right num">{s.absent}</td><td data-label={t("status.excused")} className="right num">{s.excused}</td>
                    <td data-label={t("att.rate")} className="right num font-medium">{formatPercent(s.present + s.late, s.total)}</td></tr>))}
                </tbody></table></div>
            )}
          </Section>
          <Section title={t("dash.frequentAbsence")} description={t("dash.last30days")}>
            {d.frequent.length === 0 ? <EmptyState title={t("dash.noFrequent")} /> : (
              <ul className="divide-y divide-line/70">{d.frequent.map((f) => (
                <li key={f.student_id}><Link href={`/students/${f.student_id}?tab=attendance`} className="flex items-center gap-3 px-5 py-3 hover:bg-canvas"><Avatar name={`${f.first_name} ${f.last_name}`} size={30} />
                  <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium">{f.first_name} {f.last_name}</span><span className="badge badge-danger">{t("dash.absences", { n: f.absences })}</span></Link></li>))}
              </ul>)}
          </Section>
          <Section title={t("att.absentToday")} className="lg:col-span-2">
            {d.absent.length === 0 ? <EmptyState title={t("att.noAbsent")} /> : (
              <ul className="divide-y divide-line/70">{d.absent.map((a) => (
                <li key={a.student_id}><Link href={`/students/${a.student_id}?tab=attendance`} className="flex items-center gap-3 px-5 py-3 hover:bg-canvas"><Avatar name={`${a.first_name} ${a.last_name}`} size={30} />
                  <span className="min-w-0 flex-1"><span className="block truncate text-[13.5px] font-medium">{a.first_name} {a.last_name}</span><span className="num text-[12px] text-muted">{a.admission_number}</span></span><span className="text-[13px] text-muted">{a.class_name}</span></Link></li>))}
              </ul>)}
          </Section>
          <Section title={t("dash.attendanceTrend")} description={t("dash.last14days")}>
            {pts.length > 1 ? <TrendChart data={pts} ariaLabel={t("dash.attendanceTrend")} /> : <EmptyState title={t("dash.noData")} description={t("dash.noAttendance")} />}
          </Section>
        </div>
      )}
    </>
  );
}

