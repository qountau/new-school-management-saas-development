/* eslint-disable @next/next/no-html-link-for-pages -- these anchors are CSV downloads, not pages */
import Link from "next/link";
import { Download, Search } from "lucide-react";
import { EmptyState, Metric, PageHeader, Pagination, Section } from "@/components/ui/Blocks";
import { listBalances } from "@/dal/finance";
import { can, getT, requireSchool } from "@/lib/context";
import { formatMoney, formatPhone } from "@/lib/format";
import { page as parsePage, PAGE_SIZE } from "@/lib/validation";

export default async function BalancesPage({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  const ctx = await requireSchool("finance.view");
  const t = await getT();
  const sp = await searchParams;
  const page = parsePage(sp.page);
  const { list, total, totalOutstanding } = await listBalances(ctx, { q: sp.q, page });
  const m = (v: string) => formatMoney(v, ctx.settings.currency, ctx.lang);

  return (
    <>
      <PageHeader title={t("nav.balances")} description={t("fin.balancesHint")} actions={can(ctx, "reports.export") && <a className="btn btn-secondary" href="/api/export/balances"><Download className="size-4" aria-hidden />{t("common.exportCsv")}</a>} />
      <div className="mb-6 grid gap-4 sm:grid-cols-2"><Metric label={t("fin.outstanding")} value={m(totalOutstanding)} tone={Number(totalOutstanding) > 0 ? "danger" : "success"} /><Metric label={t("fin.studentsOwing")} value={String(total)} /></div>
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

