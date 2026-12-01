import Link from "next/link";
import { StatusBadge } from "@/components/ui/Badge";
import { EmptyState, Metric, PageHeader, Section } from "@/components/ui/Blocks";
import { BarChart, ProgressBar } from "@/components/ui/charts";
import { financeOverview } from "@/dal/finance";
import { getT, requireSchool } from "@/lib/context";
import { formatDate, formatMoney, formatNumber, monthKeys, monthLabel, todayIn } from "@/lib/format";
import type { Key } from "@/lib/i18n";

export default async function FinanceOverviewPage() {
  const ctx = await requireSchool("finance.view");
  const t = await getT();
  const today = todayIn(ctx.settings.timezone);
  const { overview: o, monthly, recent, hasYear } = await financeOverview(ctx, today);
  const m = (v: string) => formatMoney(v, ctx.settings.currency, ctx.lang);
  const ratio = Number(o.invoiced) > 0 ? (Number(o.collected) / Number(o.invoiced)) * 100 : 0;
  const map = new Map(monthly.map((r) => [r.m, Number(r.total)]));
  const series = monthKeys(today, 6).map((k) => ({ label: monthLabel(k, ctx.lang), value: map.get(k) ?? 0, display: formatNumber(map.get(k) ?? 0, ctx.lang) }));

  return (
    <>
      <PageHeader title={t("fin.title")} description={hasYear ? t("fin.subtitle") : t("fin.noYearHint")} />
      <div className="stagger grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Metric index={0} label={t("fin.invoiced")} value={m(o.invoiced)} sub={t("fin.currentYear")} />
        <Metric index={1} label={t("fin.collected")} value={m(o.collected)} tone="success" />
        <Metric index={2} label={t("fin.outstanding")} value={m(o.outstanding)} />
        <Metric index={3} label={t("fin.overdue")} value={m(o.overdue)} tone={o.overdue_count > 0 ? "danger" : "default"} sub={t("dash.overdueInvoices", { n: o.overdue_count })} />
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Section title={t("dash.paymentTrend")} description={t("dash.last6months")} className="lg:col-span-2">
          {monthly.length > 0 ? <BarChart data={series} unit={ctx.settings.currency} ariaLabel={t("dash.paymentTrend")} /> : <EmptyState title={t("dash.noData")} description={t("dash.noPayments")} />}
        </Section>
        <Section title={t("dash.feeCollection")}>
          <div className="space-y-5 p-5">
            <ProgressBar value={ratio} label={t("dash.collectedOfInvoiced")} />
            <dl className="space-y-2.5 border-t border-line pt-4 text-[13.5px]">
              {([["dash.collectedToday", o.today], ["dash.collectedMonth", o.month], ["fin.reversed", o.reversed], ["fin.refunds", o.refunded]] as [Key, string][]).map(([k, v]) => (
                <div key={k} className="flex justify-between"><dt className="text-muted">{t(k)}</dt><dd className="num font-medium">{m(v)}</dd></div>
              ))}
            </dl>
          </div>
        </Section>
      </div>
      <Section title={t("dash.recentReceipts")} className="mt-6" actions={<Link href="/finance/payments" className="text-[13px] font-medium text-brand hover:underline">{t("common.viewAll")}</Link>}>
        {recent.length === 0 ? <EmptyState title={t("dash.noPayments")} /> : (
          <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("fin.receiptNo")}</th><th>{t("stu.student")}</th><th>{t("common.date")}</th><th>{t("fin.method")}</th><th className="right">{t("fin.amount")}</th></tr></thead>
            <tbody>{recent.map((r) => (
              <tr key={r.payment_id}><td data-label={t("fin.receiptNo")} className="num text-[13px]"><Link className="font-medium hover:text-brand" href={`/finance/payments/${r.payment_id}`}>{r.receipt_number}</Link></td>
                <td data-label={t("stu.student")}>{r.first_name} {r.last_name}</td><td data-label={t("common.date")} className="num text-[13px]">{formatDate(r.received_on, ctx.settings.dateFormat, ctx.lang)}</td>
                <td data-label={t("fin.method")}>{t(`method.${r.method}` as Key)}</td>
                <td data-label={t("fin.amount")} className="right"><span className="inline-flex items-center gap-2">{r.status === "reversed" && <StatusBadge status="reversed" t={t} />}<span className="num font-medium">{m(r.amount)}</span></span></td></tr>))}
            </tbody></table></div>)}
      </Section>
    </>
  );
}

