import Link from "next/link";
import { AlertTriangle, ArrowRight, CalendarCheck, CircleCheck, Plus, Receipt, UserPlus } from "lucide-react";
import { Avatar, EmptyState, Metric, PageHeader, Section } from "@/components/ui/Blocks";
import { StatusBadge } from "@/components/ui/Badge";
import { BarChart, ProgressBar, TrendChart } from "@/components/ui/charts";
import { can, type SchoolCtx } from "@/lib/context";
import type { Snapshot } from "@/dal/dashboard";
import type { FinanceOverview } from "@/dal/finance";
import { formatDate, formatDateTime, formatMoney, formatNumber, formatPercent, monthKeys, monthLabel, shortDay } from "@/lib/format";
import type { Key, T } from "@/lib/i18n";

type Base = { ctx: SchoolCtx; t: T; today: string };
const money = (c: SchoolCtx, v: string | number) => formatMoney(v, c.settings.currency, c.lang);
const asKey = (k: string) => k as Key;

function Greeting({ ctx, t, year, term, actions }: { ctx: SchoolCtx; t: T; year: string | null; term: string | null; actions?: React.ReactNode }) {
  const first = ctx.fullName.split(" ")[0] || "";
  return (
    <PageHeader
      title={t("dash.greeting", { name: first })}
      description={`${ctx.school.name}${year ? ` · ${year}` : ""}${term ? ` · ${term}` : ""}`}
      actions={actions}
    />
  );
}

function QuickActions({ ctx, t }: { ctx: SchoolCtx; t: T }) {
  return (
    <>
      {can(ctx, "students.create") && <Link href="/students/new" className="btn btn-secondary"><UserPlus className="size-4" aria-hidden />{t("dash.addStudent")}</Link>}
      {can(ctx, "attendance.record") && <Link href="/attendance" className="btn btn-secondary"><CalendarCheck className="size-4" aria-hidden />{t("dash.takeAttendance")}</Link>}
      {can(ctx, "finance.record_payment") && <Link href="/finance/payments/new" className="btn btn-primary"><Plus className="size-4" aria-hidden />{t("dash.recordPayment")}</Link>}
    </>
  );
}

function ActivityList({ items, ctx, t }: { items: { id: string; action: string; entity_type: string; created_at: Date; actor: string | null }[]; ctx: SchoolCtx; t: T }) {
  if (items.length === 0) return <EmptyState title={t("dash.noActivity")} />;
  return (
    <ul className="divide-y divide-line/70">
      {items.map((a) => (
        <li key={a.id} className="flex items-start gap-3 px-5 py-3">
          <Avatar name={a.actor ?? "?"} size={28} />
          <div className="min-w-0 flex-1">
            <p className="text-[13.5px]"><span className="font-medium">{a.actor ?? t("common.system")}</span> · {t(asKey(`audit.action.${a.action}`))} {t(asKey(`audit.entity.${a.entity_type}`))}</p>
            <p className="text-[12px] text-muted">{formatDateTime(a.created_at, ctx.settings.dateFormat, ctx.lang, ctx.settings.timezone)}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

function Alerts({ ctx, t, snap }: { ctx: SchoolCtx; t: T; snap: Snapshot }) {
  const items: { text: string; href?: string }[] = [];
  if (snap.overdueCount) items.push({ text: t("dash.alert.overdue", { n: snap.overdueCount }), href: "/finance/invoices?status=overdue" });
  if (snap.classesPending && snap.classesPending.length) items.push({ text: t("dash.alert.pendingAttendance", { n: snap.classesPending.length }), href: "/attendance" });
  if (snap.noGuardian) items.push({ text: t("dash.alert.noGuardian", { n: snap.noGuardian }), href: "/students" });
  return (
    <Section title={t("dash.alerts")}>
      {items.length === 0 ? (
        <div className="flex items-center gap-2.5 px-5 py-5 text-[13.5px] text-success"><CircleCheck className="size-[18px]" aria-hidden />{t("dash.noAlerts")}</div>
      ) : (
        <ul className="divide-y divide-line/70">
          {items.map((i) => (
            <li key={i.text}>
              <Link href={i.href ?? "#"} className="flex items-center gap-3 px-5 py-3 text-[13.5px] hover:bg-canvas">
                <AlertTriangle className="size-4 shrink-0 text-warning" aria-hidden /><span className="flex-1">{i.text}</span><ArrowRight className="size-4 text-muted" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function attendanceMetric(ctx: SchoolCtx, t: T, snap: Snapshot) {
  const a = snap.attendanceToday;
  if (!a || a.total === 0) return { value: "—", sub: t("dash.attendanceNotTaken") };
  return { value: formatPercent(a.attended, a.total), sub: t("dash.attendanceOf", { a: formatNumber(a.attended, ctx.lang), b: formatNumber(a.total, ctx.lang) }) };
}

function trendPoints(trend: { d: string; attended: number; total: number }[], lang: SchoolCtx["lang"]) {
  return trend.filter((x) => x.total > 0).map((x) => ({ label: shortDay(x.d, lang), value: Math.round((x.attended / x.total) * 100), display: `${Math.round((x.attended / x.total) * 100)}` }));
}

function monthSeries(rowsIn: { label: string; value: number }[], today: string, lang: SchoolCtx["lang"]) {
  const map = new Map(rowsIn.map((r) => [r.label, r.value]));
  return monthKeys(today, 6).map((k) => ({ label: monthLabel(k, lang), value: map.get(k) ?? 0 }));
}

// ---------------------------------------------------------------- Owner ----
export function OwnerDashboard({ ctx, t, today, snap, year, term, activity, trend, monthly }: Base & {
  snap: Snapshot; year: string | null; term: string | null; activity: Parameters<typeof ActivityList>[0]["items"];
  trend: { d: string; attended: number; total: number }[]; monthly: { m: string; total: string }[];
}) {
  const att = attendanceMetric(ctx, t, snap);
  const ratio = snap.collectedRatio ? (Number(snap.collectedRatio.invoiced) > 0 ? (Number(snap.collectedRatio.collected) / Number(snap.collectedRatio.invoiced)) * 100 : 0) : 0;
  const pts = trendPoints(trend, ctx.lang);
  return (
    <>
      <Greeting ctx={ctx} t={t} year={year} term={term} actions={<QuickActions ctx={ctx} t={t} />} />
      <div className="stagger grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Metric index={0} label={t("dash.enrolled")} value={snap.students === null ? "—" : formatNumber(snap.students, ctx.lang)} sub={t("dash.activeStudents")} />
        <Metric index={1} label={t("dash.activeStaff")} value={snap.staff === null ? "—" : formatNumber(snap.staff, ctx.lang)} sub={t("dash.employeeRecords")} />
        <Metric index={2} label={t("dash.todayAttendance")} value={att.value} sub={att.sub} />
        <Metric index={3} label={t("dash.outstanding")} value={snap.outstanding === null ? "—" : money(ctx, snap.outstanding)} sub={snap.overdueCount ? t("dash.overdueInvoices", { n: snap.overdueCount }) : undefined} tone={snap.overdueCount ? "danger" : "default"} />
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Section title={t("dash.admissionsTrend")} description={t("dash.last6months")}>
            {snap.admissions && snap.admissions.some((x) => x.value > 0)
              ? <BarChart data={monthSeries(snap.admissions, today, ctx.lang)} unit={t("dash.students")} ariaLabel={t("dash.admissionsTrend")} />
              : <EmptyState title={t("dash.noData")} description={t("dash.noAdmissions")} />}
          </Section>
          <div className="grid gap-6 md:grid-cols-2">
            <Section title={t("dash.attendanceTrend")} description={t("dash.last14days")}>
              {pts.length > 1 ? <TrendChart data={pts} ariaLabel={t("dash.attendanceTrend")} /> : <EmptyState title={t("dash.noData")} description={t("dash.noAttendance")} />}
            </Section>
            <Section title={t("dash.feeCollection")}>
              <div className="space-y-5 p-5">
                {snap.collectedRatio && Number(snap.collectedRatio.invoiced) > 0 ? (
                  <>
                    <ProgressBar value={ratio} label={t("dash.collectedOfInvoiced")} right={`${Math.round(ratio)}%`} />
                    <dl className="grid grid-cols-2 gap-4 text-[13px]">
                      <div><dt className="text-muted">{t("fin.invoiced")}</dt><dd className="num mt-0.5 font-medium">{money(ctx, snap.collectedRatio.invoiced)}</dd></div>
                      <div><dt className="text-muted">{t("fin.collected")}</dt><dd className="num mt-0.5 font-medium">{money(ctx, snap.collectedRatio.collected)}</dd></div>
                    </dl>
                  </>
                ) : <EmptyState title={t("dash.noData")} description={t("dash.noInvoices")} />}
                {monthly.length > 0 && <p className="text-[12px] text-muted">{t("dash.collectedMonths", { n: monthly.length })}</p>}
              </div>
            </Section>
          </div>
        </div>
        <div className="space-y-6">
          <Alerts ctx={ctx} t={t} snap={snap} />
          <Section title={t("dash.recentActivity")}><ActivityList items={activity} ctx={ctx} t={t} /></Section>
        </div>
      </div>
    </>
  );
}

// ----------------------------------------------------------- Headmaster ----
export function HeadDashboard({ ctx, t, today, snap, year, term, activity, trend, frequent, exams }: Base & {
  snap: Snapshot; year: string | null; term: string | null; activity: Parameters<typeof ActivityList>[0]["items"];
  trend: { d: string; attended: number; total: number }[]; frequent: { student_id: string; first_name: string; last_name: string; admission_number: string; absences: number }[];
  exams: { pending: number; draft: number; published: number } | null;
}) {
  const att = attendanceMetric(ctx, t, snap);
  const pts = trendPoints(trend, ctx.lang);
  void today;
  return (
    <>
      <Greeting ctx={ctx} t={t} year={year} term={term} actions={<QuickActions ctx={ctx} t={t} />} />
      <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
        <Section title={t("dash.todayAttendance")} description={att.sub}>
          <div className="grid gap-6 p-5 sm:grid-cols-[auto_1fr] sm:items-center">
            <p className="num text-[48px] font-medium leading-none text-brand">{att.value}</p>
            <div>
              <p className="mb-2 text-[13px] font-medium">{t("dash.classesPending")}</p>
              {snap.classesPending && snap.classesPending.length > 0 ? (
                <ul className="flex flex-wrap gap-2">{snap.classesPending.map((c) => <li key={c.id}><Link href={`/attendance/take?class=${c.id}`} className="badge badge-warning hover:underline">{c.name}</Link></li>)}</ul>
              ) : <p className="text-[13px] text-muted">{snap.classesPending ? t("dash.allSubmitted") : "—"}</p>}
            </div>
          </div>
        </Section>
        <div className="stagger grid grid-cols-2 gap-4 lg:grid-cols-1">
          <Metric index={0} label={t("dash.enrolled")} value={snap.students === null ? "—" : formatNumber(snap.students, ctx.lang)} />
          <Metric index={1} label={t("dash.activeStaff")} value={snap.staff === null ? "—" : formatNumber(snap.staff, ctx.lang)} />
        </div>
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Section title={t("dash.enrolmentByClass")} className="lg:col-span-2">
          {snap.byClass && snap.byClass.length > 0 ? <BarChart data={snap.byClass} unit={t("dash.students")} ariaLabel={t("dash.enrolmentByClass")} /> : <EmptyState title={t("dash.noData")} description={t("dash.noEnrolments")} />}
        </Section>
        <Section title={t("dash.frequentAbsence")} description={t("dash.last30days")}>
          {frequent.length === 0 ? <EmptyState title={t("dash.noFrequent")} /> : (
            <ul className="divide-y divide-line/70">
              {frequent.map((f) => (
                <li key={f.student_id}><Link href={`/students/${f.student_id}?tab=attendance`} className="flex items-center gap-3 px-5 py-3 hover:bg-canvas">
                  <Avatar name={`${f.first_name} ${f.last_name}`} size={30} />
                  <div className="min-w-0 flex-1"><p className="truncate text-[13.5px] font-medium">{f.first_name} {f.last_name}</p><p className="num text-[12px] text-muted">{f.admission_number}</p></div>
                  <span className="badge badge-danger">{t("dash.absences", { n: f.absences })}</span>
                </Link></li>
              ))}
            </ul>
          )}
        </Section>
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Section title={t("dash.attendanceTrend")} description={t("dash.last14days")} className="lg:col-span-2">
          {pts.length > 1 ? <TrendChart data={pts} ariaLabel={t("dash.attendanceTrend")} /> : <EmptyState title={t("dash.noData")} description={t("dash.noAttendance")} />}
        </Section>
        <Section title={t("dash.pendingApprovals")}>
          {!exams || exams.pending === 0 && exams.draft === 0 ? (
            <div className="flex items-center gap-2.5 px-5 py-5 text-[13.5px] text-success"><CircleCheck className="size-[18px]" aria-hidden />{t("dash.noApprovals")}</div>
          ) : (
            <ul className="divide-y divide-line/70">
              {exams.draft > 0 && <li className="flex items-center justify-between px-5 py-3 text-[13.5px]"><span>{t("dash.examsDraft")}</span><span className="num font-medium">{exams.draft}</span></li>}
              {exams.pending > 0 && (
                <li className="flex items-center justify-between px-5 py-3 text-[13.5px]">
                  <span>{t("dash.examsPending")}</span><span className="num font-medium">{exams.pending}</span>
                </li>
              )}
            </ul>
          )}
          {exams && exams.published > 0 && <p className="border-t border-line px-5 py-3 text-[12.5px] text-muted">{t("dash.examsPublished", { n: exams.published })}</p>}
        </Section>
      </div>
      <Section title={t("dash.recentActivity")} className="mt-6"><ActivityList items={activity} ctx={ctx} t={t} /></Section>
    </>
  );
}

// -------------------------------------------------------------- Finance ----
export function FinanceDashboard({ ctx, t, today, ov, monthly, recent, top, pendingStudents }: Base & {
  ov: FinanceOverview; monthly: { m: string; total: string }[];
  recent: { payment_id: string; receipt_number: string; amount: string; method: string; first_name: string; last_name: string; received_on: string; status: string }[];
  top: { student_id: string; first_name: string; last_name: string; balance: string; overdue: string }[]; pendingStudents: number;
}) {
  const map = new Map(monthly.map((r) => [r.m, Number(r.total)]));
  const series = monthKeys(today, 6).map((k) => ({ label: monthLabel(k, ctx.lang), value: map.get(k) ?? 0, display: formatNumber(map.get(k) ?? 0, ctx.lang) }));
  return (
    <>
      <PageHeader title={t("dash.financeTitle")} description={`${ctx.school.name} · ${formatDate(today, ctx.settings.dateFormat, ctx.lang)}`}
        actions={<>{can(ctx, "finance.manage_fees") && <Link href="/finance/fees" className="btn btn-secondary">{t("dash.generateInvoices")}</Link>}{can(ctx, "finance.record_payment") && <Link href="/finance/payments/new" className="btn btn-primary"><Plus className="size-4" aria-hidden />{t("dash.recordPayment")}</Link>}</>} />
      <div className="stagger grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Metric index={0} label={t("dash.collectedToday")} value={money(ctx, ov.today)} />
        <Metric index={1} label={t("dash.collectedMonth")} value={money(ctx, ov.month)} sub={t("dash.expensesMonth", { v: money(ctx, ov.expenses_month) })} />
        <Metric index={2} label={t("dash.outstanding")} value={money(ctx, ov.outstanding)} />
        <Metric index={3} label={t("fin.overdue")} value={money(ctx, ov.overdue)} sub={t("dash.overdueInvoices", { n: ov.overdue_count })} tone={ov.overdue_count ? "danger" : "default"} />
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Section title={t("dash.paymentTrend")} description={t("dash.last6months")} className="lg:col-span-2">
          {monthly.length > 0 ? <BarChart data={series} unit={ctx.settings.currency} ariaLabel={t("dash.paymentTrend")} /> : <EmptyState title={t("dash.noData")} description={t("dash.noPayments")} />}
        </Section>
        <Section title={t("dash.financeAlerts")}>
          <ul className="divide-y divide-line/70 text-[13.5px]">
            <li className="flex justify-between px-5 py-3"><span>{t("dash.studentsNoInvoice")}</span><span className="num font-medium">{pendingStudents}</span></li>
            <li className="flex justify-between px-5 py-3"><span>{t("fin.reversed")}</span><span className="num font-medium">{money(ctx, ov.reversed)}</span></li>
            <li className="flex justify-between px-5 py-3"><span>{t("fin.refunds")}</span><span className="num font-medium">{money(ctx, ov.refunded)}</span></li>
          </ul>
        </Section>
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Section title={t("dash.topBalances")} actions={<Link href="/finance/balances" className="text-[13px] font-medium text-brand hover:underline">{t("common.viewAll")}</Link>}>
          {top.length === 0 ? <EmptyState title={t("dash.noBalances")} /> : (
            <ul className="divide-y divide-line/70">{top.map((r) => (
              <li key={r.student_id}><Link href={`/students/${r.student_id}?tab=fees`} className="flex items-center justify-between gap-3 px-5 py-3 hover:bg-canvas">
                <span className="truncate text-[13.5px] font-medium">{r.first_name} {r.last_name}</span>
                <span className="flex items-center gap-2">{Number(r.overdue) > 0 && <span className="badge badge-danger">{t("status.overdue")}</span>}<span className="num text-[13.5px]">{money(ctx, r.balance)}</span></span>
              </Link></li>))}
            </ul>)}
        </Section>
        <Section title={t("dash.recentReceipts")} actions={<Link href="/finance/payments" className="text-[13px] font-medium text-brand hover:underline">{t("common.viewAll")}</Link>}>
          {recent.length === 0 ? <EmptyState title={t("dash.noPayments")} /> : (
            <ul className="divide-y divide-line/70">{recent.map((r) => (
              <li key={r.payment_id}><Link href={`/finance/payments/${r.payment_id}`} className="flex items-center justify-between gap-3 px-5 py-3 hover:bg-canvas">
                <span className="min-w-0"><span className="block truncate text-[13.5px] font-medium">{r.first_name} {r.last_name}</span><span className="num text-[12px] text-muted">{r.receipt_number} · {formatDate(r.received_on, ctx.settings.dateFormat, ctx.lang)}</span></span>
                <span className="flex items-center gap-2">{r.status === "reversed" && <StatusBadge status="reversed" t={t} />}<span className="num text-[13.5px] font-medium">{money(ctx, r.amount)}</span></span>
              </Link></li>))}
            </ul>)}
        </Section>
      </div>
      <p className="sr-only"><Receipt aria-hidden /></p>
    </>
  );
}

// -------------------------------------------------------------- Teacher ----
export function TeacherDashboard({ ctx, t, assignments, exams }: Base & {
  assignments: { id: string; class_id: string; stream_id: string | null; class_name: string; stream_name: string | null; subject_name: string | null; is_class_teacher: boolean; taken: boolean; students: number }[];
  exams?: { pending: number; draft: number; published: number } | null;
}) {
  const pending = assignments.filter((a) => !a.taken && a.is_class_teacher);
  return (
    <>
      <Greeting ctx={ctx} t={t} year={null} term={null} />
      <div className="grid gap-6 lg:grid-cols-3">
        <Section title={t("dash.myClasses")} className="lg:col-span-2">
          {assignments.length === 0 ? <EmptyState title={t("dash.noAssignments")} description={t("dash.noAssignmentsHint")} /> : (
            <ul className="stagger grid gap-px bg-line/70 sm:grid-cols-2">
              {assignments.map((a, i) => (
                <li key={a.id} className="bg-surface p-5" style={{ ["--i" as string]: i }}>
                  <div className="flex items-start justify-between gap-2">
                    <div><p className="text-[15px] font-semibold">{a.class_name}{a.stream_name ? ` ${a.stream_name}` : ""}</p><p className="text-[13px] text-muted">{a.subject_name ?? t("dash.classTeacher")}</p></div>
                    {a.is_class_teacher && <span className="badge badge-info">{t("dash.classTeacher")}</span>}
                  </div>
                  <p className="num mt-3 text-[13px] text-muted">{t("dash.studentsCount", { n: a.students })}</p>
                  {a.is_class_teacher && (
                    <div className="mt-3">
                      {a.taken ? <span className="badge badge-success">{t("dash.attendanceSubmitted")}</span>
                        : can(ctx, "attendance.record") && <Link className="btn btn-primary btn-sm" href={`/attendance/take?class=${a.class_id}${a.stream_id ? `&stream=${a.stream_id}` : ""}`}>{t("dash.takeAttendance")}</Link>}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Section>
        <div className="space-y-6">
          <Section title={t("dash.tasks")}>
            {pending.length === 0 ? <div className="flex items-center gap-2.5 px-5 py-5 text-[13.5px] text-success"><CircleCheck className="size-[18px]" aria-hidden />{t("dash.noTasks")}</div> : (
              <ul className="divide-y divide-line/70">{pending.map((p) => <li key={p.id} className="flex items-center gap-3 px-5 py-3 text-[13.5px]"><CalendarCheck className="size-4 text-warning" aria-hidden />{t("dash.attendanceDue", { c: `${p.class_name}${p.stream_name ? ` ${p.stream_name}` : ""}` })}</li>)}</ul>
            )}
          </Section>
          <Section title={t("dash.marksEntry")}>
            {exams && exams.draft > 0 ? (
              <Link href="/exams" className="flex items-center justify-between px-5 py-4 text-[13.5px] hover:bg-canvas">
                <span>{t("dash.examsDraft")}</span><span className="num font-medium">{exams.draft}</span>
              </Link>
            ) : <EmptyState title={t("dash.noTasks")} />}
          </Section>
        </div>
      </div>
    </>
  );
}

// --------------------------------------------------------------- Parent ----
export function ParentDashboard({ ctx, t, kids, payments, announcements }: Base & {
  kids: { id: string; first_name: string; last_name: string; admission_number: string; class_name: string | null; attended: number; total: number; balance: string; overdue: string }[];
  payments: { id: string; receipt_number: string; amount: string; currency: string; received_on: string; first_name: string; status: string }[];
  announcements?: { id: string; title: string; body: string; publish_on: string }[];
}) {
  return (
    <div className="mx-auto max-w-3xl">
      <Greeting ctx={ctx} t={t} year={null} term={null} />
      {kids.length === 0 ? (
        <div className="panel"><EmptyState title={t("dash.noChildren")} description={t("dash.noChildrenHint")} /></div>
      ) : (
        <div className="stagger space-y-4">
          {kids.map((c, i) => (
            <article key={c.id} className="panel p-5" style={{ ["--i" as string]: i }}>
              <div className="flex items-center gap-3.5">
                <Avatar name={`${c.first_name} ${c.last_name}`} size={48} />
                <div className="min-w-0 flex-1"><h2 className="truncate text-[17px]">{c.first_name} {c.last_name}</h2><p className="text-[13px] text-muted">{c.class_name ?? t("common.notEnrolled")} · <span className="num">{c.admission_number}</span></p></div>
                <Link href={`/students/${c.id}`} className="btn btn-secondary btn-sm">{t("common.open")}</Link>
              </div>
              <dl className="mt-5 grid grid-cols-2 gap-4 border-t border-line pt-4">
                <div><dt className="text-[12.5px] text-muted">{t("dash.attendance30")}</dt><dd className="num mt-1 text-[20px] font-medium">{c.total > 0 ? formatPercent(c.attended, c.total) : "—"}</dd></div>
                <div><dt className="text-[12.5px] text-muted">{t("fin.balance")}</dt><dd className={`num mt-1 text-[20px] font-medium ${Number(c.overdue) > 0 ? "text-danger" : ""}`}>{money(ctx, c.balance)}</dd>{Number(c.overdue) > 0 && <p className="mt-1 text-[12px] font-medium text-danger">{t("fin.overdueAmount", { v: money(ctx, c.overdue) })}</p>}</div>
              </dl>
            </article>
          ))}
        </div>
      )}
      <Section title={t("dash.recentPayments")} className="mt-6">
        {payments.length === 0 ? <EmptyState title={t("dash.noPayments")} /> : (
          <ul className="divide-y divide-line/70">{payments.map((p) => (
            <li key={p.id}><Link href={`/finance/payments/${p.id}`} className="flex items-center justify-between gap-3 px-5 py-3 hover:bg-canvas">
              <span><span className="block text-[13.5px] font-medium">{p.first_name}</span><span className="num text-[12px] text-muted">{p.receipt_number} · {formatDate(p.received_on, ctx.settings.dateFormat, ctx.lang)}</span></span>
              <span className="flex items-center gap-2">{p.status === "reversed" && <StatusBadge status="reversed" t={t} />}<span className="num text-[13.5px] font-medium">{money(ctx, p.amount)}</span></span>
            </Link></li>))}
          </ul>)}
      </Section>
      <Section title={t("dash.announcements")} className="mt-6" actions={<Link href="/announcements" className="text-[13px] font-medium text-brand hover:underline">{t("common.viewAll")}</Link>}>
        {!announcements || announcements.length === 0 ? <EmptyState title={t("ann.nonePublished")} /> : (
          <ul className="divide-y divide-line/70">{announcements.slice(0, 5).map((a) => (
            <li key={a.id} className="px-5 py-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="text-[14px] font-semibold">{a.title}</p>
                <p className="num text-[12px] text-muted">{formatDate(a.publish_on, ctx.settings.dateFormat, ctx.lang)}</p>
              </div>
              <p className="mt-0.5 line-clamp-2 text-[13px] text-muted">{a.body}</p>
            </li>
          ))}</ul>
        )}
      </Section>
    </div>
  );
}
