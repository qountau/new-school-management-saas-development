/* eslint-disable @next/next/no-html-link-for-pages -- these anchors are CSV downloads, not pages */
import Link from "next/link";
import { Download, Search } from "lucide-react";
import { StatusBadge } from "@/components/ui/Badge";
import { EmptyState, PageHeader, Pagination, Section, SortTh } from "@/components/ui/Blocks";
import { listInvoices, PAY_STATUSES } from "@/dal/finance";
import { can, getT, requireSchool } from "@/lib/context";
import { formatDate, formatMoney } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { page as parsePage, PAGE_SIZE } from "@/lib/validation";

type SP = { q?: string; status?: string; sort?: string; dir?: string; page?: string };

export default async function InvoicesPage({ searchParams }: { searchParams: Promise<SP> }) {
  const ctx = await requireSchool("finance.view");
  const t = await getT();
  const sp = await searchParams;
  const page = parsePage(sp.page);
  const { list, total } = await listInvoices(ctx, { ...sp, page });
  const params = { q: sp.q, status: sp.status, sort: sp.sort, dir: sp.dir };
  const m = (v: string) => formatMoney(v, ctx.settings.currency, ctx.lang);
  const filtered = !!(sp.q || sp.status);

  return (
    <>
      <PageHeader title={t("nav.invoices")} description={t("fin.invoicesHint")} actions={can(ctx, "reports.export") && <a className="btn btn-secondary" href="/api/export/invoices"><Download className="size-4" aria-hidden />{t("common.exportCsv")}</a>} />
      <Section>
        <form method="get" className="flex flex-col gap-3 border-b border-line p-4 sm:flex-row">
          <div className="relative flex-1"><label className="sr-only" htmlFor="q">{t("common.search")}</label><Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" aria-hidden />
            <input id="q" name="q" defaultValue={sp.q} placeholder={t("fin.searchInvoices")} className="input pl-9" /></div>
          <div className="sm:w-48"><label className="sr-only" htmlFor="status">{t("common.status")}</label>
            <select id="status" name="status" defaultValue={sp.status ?? ""} className="input"><option value="">{t("common.allStatuses")}</option>{PAY_STATUSES.map((s) => <option key={s} value={s}>{t(`status.${s}` as Key)}</option>)}</select></div>
          <div className="flex gap-2"><button className="btn btn-primary" type="submit">{t("common.filter")}</button>{filtered && <Link href="/finance/invoices" className="btn btn-secondary">{t("common.clear")}</Link>}</div>
        </form>
        {list.length === 0 ? <EmptyState title={filtered ? t("common.noResults") : t("fin.noInvoices")} description={filtered ? t("common.noResultsHint") : t("fin.noInvoicesHint")} /> : (
          <>
            <div className="overflow-x-auto"><table className="data-table stack"><caption className="sr-only">{t("nav.invoices")}</caption>
              <thead><tr><SortTh label={t("fin.invoiceNo")} field="number" sort={sp.sort} dir={sp.dir} basePath="/finance/invoices" params={params} /><SortTh label={t("stu.student")} field="student" sort={sp.sort} dir={sp.dir} basePath="/finance/invoices" params={params} />
                <SortTh label={t("fin.dueOn")} field="due" sort={sp.sort} dir={sp.dir} basePath="/finance/invoices" params={params} /><th className="right">{t("fin.amountDue")}</th><th className="right">{t("fin.paid")}</th>
                <SortTh label={t("fin.balance")} field="balance" sort={sp.sort} dir={sp.dir} basePath="/finance/invoices" params={params} className="right" /><SortTh label={t("common.status")} field="status" sort={sp.sort} dir={sp.dir} basePath="/finance/invoices" params={params} /></tr></thead>
              <tbody>{list.map((i) => (
                <tr key={i.invoice_id}>
                  <td data-label={t("fin.invoiceNo")} className="num text-[13px]"><Link className="font-medium hover:text-brand" href={`/finance/invoices/${i.invoice_id}`}>{i.invoice_number}</Link></td>
                  <td data-label={t("stu.student")}><Link className="hover:text-brand" href={`/students/${i.student_id}?tab=fees`}>{i.first_name} {i.last_name}</Link></td>
                  <td data-label={t("fin.dueOn")} className="num text-[13px]">{formatDate(i.due_on, ctx.settings.dateFormat, ctx.lang)}</td>
                  <td data-label={t("fin.amountDue")} className="right num">{m(i.amount_due)}</td><td data-label={t("fin.paid")} className="right num">{m(i.paid_amount)}</td>
                  <td data-label={t("fin.balance")} className="right num font-medium">{m(i.balance)}</td><td data-label={t("common.status")}><StatusBadge status={i.payment_status} t={t} /></td>
                </tr>))}
              </tbody></table></div>
            <Pagination page={page} total={total} pageSize={PAGE_SIZE} params={params} basePath="/finance/invoices" t={t} />
          </>)}
      </Section>
    </>
  );
}

