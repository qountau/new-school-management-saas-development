/* eslint-disable @next/next/no-html-link-for-pages -- these anchors are CSV downloads, not pages */
import Link from "next/link";
import { Download, Search } from "lucide-react";
import { EmptyState, Metric, PageHeader, Pagination, Section } from "@/components/ui/Blocks";
import { ActionDialog } from "@/components/ui/dialog";
import { TextField } from "@/components/ui/Form";
import { closePeriodAction, reopenPeriodAction } from "../actions";
import { listBalances, listClosedPeriods } from "@/dal/finance";
import { can, getT, requireSchool } from "@/lib/context";
import { formatMoney, formatPhone } from "@/lib/format";
import { page as parsePage, PAGE_SIZE } from "@/lib/validation";

export default async function BalancesPage({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  const ctx = await requireSchool("finance.view");
  const t = await getT();
  const sp = await searchParams;
  const page = parsePage(sp.page);
  const { list, total, totalOutstanding } = await listBalances(ctx, { q: sp.q, page });
  // S2-056: a closed month refuses new money. Closing needs finance.manage_fees to undo a
  // mistake; reopening needs finance.approve_refund, held by a different desk.
  const periods = await listClosedPeriods(ctx);
  const closed = periods.filter((p) => p.status === "closed");
  const m = (v: string) => formatMoney(v, ctx.settings.currency, ctx.lang);

  return (
    <>
      <PageHeader title={t("nav.balances")} description={t("fin.balancesHint")} actions={can(ctx, "reports.export") && <a className="btn btn-secondary" href="/api/export/balances"><Download className="size-4" aria-hidden />{t("common.exportCsv")}</a>} />
      <div className="mb-6 grid gap-4 sm:grid-cols-2"><Metric label={t("fin.outstanding")} value={m(totalOutstanding)} tone={Number(totalOutstanding) > 0 ? "danger" : "success"} /><Metric label={t("fin.studentsOwing")} value={String(total)} /></div>

      {/* S2-056: closed months. The gate lives in the database; this is the way to use it. */}
      <div className="mb-6">
        <Section
          title={t("fin.periods")}
          actions={can(ctx, "finance.manage_fees") && (
            <ActionDialog action={closePeriodAction} title={t("fin.closePeriod")} trigger={t("fin.closePeriod")} submitLabel={t("common.save")}>
              <div className="grid gap-4 sm:grid-cols-2">
                <TextField name="period_year" label={t("fin.periodYear")} required defaultValue={String(new Date().getFullYear())} inputMode="numeric" />
                <TextField name="period_month" label={t("fin.periodMonth")} required inputMode="numeric" />
              </div>
              <TextField name="reason" label={t("fin.periodReason")} required maxLength={300} />
            </ActionDialog>
          )}
        >
          {closed.length === 0
            ? <EmptyState title={t("fin.noClosedPeriods")} description={t("fin.noClosedPeriodsHint")} />
            : (
              <ul className="divide-y divide-line">
                {closed.map((p) => (
                  <li key={`${p.period_year}-${p.period_month}`} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                    <span className="num font-medium">{p.period_year}-{String(p.period_month).padStart(2, "0")}</span>
                    <span className="text-[12px] text-muted">{p.closed_reason}</span>
                    {can(ctx, "finance.approve_refund") && (
                      <ActionDialog action={reopenPeriodAction} title={t("fin.reopenPeriod")} trigger={t("fin.reopenPeriod")} submitLabel={t("common.save")} variant="danger">
                        <input type="hidden" name="period_year" value={p.period_year} />
                        <input type="hidden" name="period_month" value={p.period_month} />
                        <TextField name="reason" label={t("fin.periodReason")} required maxLength={300} />
                      </ActionDialog>
                    )}
                  </li>
                ))}
              </ul>
            )}
        </Section>
      </div>
      <Section>
        <form method="get" className="flex gap-3 border-b border-line p-4">
          <div className="relative flex-1"><label className="sr-only" htmlFor="q">{t("common.search")}</label><Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" aria-hidden /><input id="q" name="q" defaultValue={sp.q} placeholder={t("stu.searchPlaceholder")} className="input pl-9" /></div>
          <button className="btn btn-primary" type="submit">{t("common.filter")}</button>
        </form>
        {list.length === 0 ? <EmptyState title={t("fin.noBalances")} description={t("fin.noBalancesHint")} /> : (
          <>
            <div className="overflow-x-auto"><table className="data-table stack"><caption className="sr-only">{t("nav.balances")}</caption>
              <thead><tr><th>{t("stu.student")}</th><th>{t("stu.class")}</th><th>{t("fin.guardianPhone")}</th><th className="right">{t("fin.openInvoices")}</th><th className="right">{t("fin.overdue")}</th><th className="right">{t("fin.balance")}</th></tr></thead>
              <tbody>{list.map((r) => (
                <tr key={r.student_id}><td data-label={t("stu.student")}><Link className="font-medium hover:text-brand" href={`/students/${r.student_id}?tab=fees`}>{r.first_name} {r.last_name}</Link><span className="num ml-2 text-[12px] text-muted">{r.admission_number}</span></td>
                  <td data-label={t("stu.class")}>{r.class_name ?? "—"}</td><td data-label={t("fin.guardianPhone")} className="num text-[13px]">{formatPhone(r.phone)}</td><td data-label={t("fin.openInvoices")} className="right num">{r.open_invoices}</td>
                  <td data-label={t("fin.overdue")} className={`right num ${Number(r.overdue) > 0 ? "font-medium text-danger" : "text-muted"}`}>{Number(r.overdue) > 0 ? m(r.overdue) : "—"}</td>
                  <td data-label={t("fin.balance")} className="right num font-medium">{m(r.balance)}</td></tr>))}
              </tbody></table></div>
            <Pagination page={page} total={total} pageSize={PAGE_SIZE} params={{ q: sp.q }} basePath="/finance/balances" t={t} />
          </>)}
      </Section>
    </>
  );
}

