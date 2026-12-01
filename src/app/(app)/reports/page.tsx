import { Download } from "lucide-react";
import { EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { ProgressBar } from "@/components/ui/charts";
import { reportsData } from "@/dal/reports";
import { can, getT, requireSchool } from "@/lib/context";
import { formatMoney, formatNumber, formatPercent, todayIn } from "@/lib/format";

export default async function ReportsPage() {
  const ctx = await requireSchool("reports.view");
  const t = await getT();
  const d = await reportsData(ctx, todayIn(ctx.settings.timezone));
  const m = (v: string) => formatMoney(v, ctx.settings.currency, ctx.lang);
  const exports: { kind: string; label: string; show: boolean }[] = [
    { kind: "students", label: t("rep.exportStudents"), show: can(ctx, "students.view") },
    { kind: "invoices", label: t("rep.exportInvoices"), show: can(ctx, "finance.view") },
    { kind: "payments", label: t("rep.exportPayments"), show: can(ctx, "finance.view") },
    { kind: "balances", label: t("rep.exportBalances"), show: can(ctx, "finance.view") },
  ];

  return (
    <>
      <PageHeader title={t("rep.title")} description={t("rep.subtitle")} />
      <div className="space-y-6">
        {d.enrolment && (
          <Section title={t("rep.enrolment")} description={t("rep.currentYear")}>
            {d.enrolment.length === 0 ? <EmptyState title={t("dash.noEnrolments")} /> : (
              <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("stu.class")}</th><th className="right">{t("stu.female")}</th><th className="right">{t("stu.male")}</th><th className="right">{t("common.total")}</th></tr></thead>
                <tbody>{d.enrolment.map((r) => <tr key={r.name}><td data-label={t("stu.class")} className="font-medium">{r.name}</td><td data-label={t("stu.female")} className="right num">{r.female}</td><td data-label={t("stu.male")} className="right num">{r.male}</td><td data-label={t("common.total")} className="right num font-medium">{r.total}</td></tr>)}
                  <tr className="bg-canvas/60 font-medium"><td data-label="">{t("common.total")}</td><td data-label="" className="right num">{d.enrolment.reduce((a, r) => a + r.female, 0)}</td><td data-label="" className="right num">{d.enrolment.reduce((a, r) => a + r.male, 0)}</td><td data-label="" className="right num">{d.enrolment.reduce((a, r) => a + r.total, 0)}</td></tr>
                </tbody></table></div>)}
          </Section>)}
        {d.attendance && (
          <Section title={t("rep.attendance")} description={t("dash.last30days")}>
            {d.attendance.length === 0 ? <EmptyState title={t("dash.noAttendance")} /> : (
              <div className="grid gap-5 p-5 sm:grid-cols-2">{d.attendance.map((r) => <ProgressBar key={r.name} value={r.total ? (r.attended / r.total) * 100 : 0} label={r.name} right={`${formatPercent(r.attended, r.total)} · ${t("dash.absences", { n: formatNumber(r.absent, ctx.lang) })}`} />)}</div>)}
          </Section>)}
        {d.finance && (
          <Section title={t("rep.fees")} description={t("fin.currentYear")}>
            {d.finance.length === 0 ? <EmptyState title={t("dash.noInvoices")} /> : (
              <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("stu.class")}</th><th className="right">{t("fin.invoiced")}</th><th className="right">{t("fin.collected")}</th><th className="right">{t("fin.outstanding")}</th><th className="right">{t("rep.collectionRate")}</th></tr></thead>
                <tbody>{d.finance.map((r) => <tr key={r.name}><td data-label={t("stu.class")} className="font-medium">{r.name}</td><td data-label={t("fin.invoiced")} className="right num">{m(r.invoiced)}</td><td data-label={t("fin.collected")} className="right num">{m(r.collected)}</td><td data-label={t("fin.outstanding")} className="right num">{m(r.outstanding)}</td><td data-label={t("rep.collectionRate")} className="right num font-medium">{formatPercent(Number(r.collected), Number(r.invoiced))}</td></tr>)}</tbody></table></div>)}
          </Section>)}
        {can(ctx, "reports.export") && (
          <Section title={t("rep.exports")} description={t("rep.exportsHint")}>
            <ul className="grid gap-px bg-line/70 sm:grid-cols-2">{exports.filter((e) => e.show).map((e) => (
              <li key={e.kind} className="bg-surface"><a href={`/api/export/${e.kind}`} className="flex items-center justify-between gap-3 px-5 py-4 text-[13.5px] font-medium hover:bg-canvas">{e.label}<Download className="size-4 text-muted" aria-hidden /></a></li>))}
            </ul>
          </Section>)}
      </div>
    </>
  );
}

