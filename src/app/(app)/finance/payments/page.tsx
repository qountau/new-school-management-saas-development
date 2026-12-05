/* eslint-disable @next/next/no-html-link-for-pages -- these anchors are CSV downloads, not pages */
import Link from "next/link";
import { Download, Plus, Search } from "lucide-react";
import { StatusBadge } from "@/components/ui/Badge";
import { EmptyState, PageHeader, Pagination, Section } from "@/components/ui/Blocks";
import { listPayments, PAYMENT_METHODS } from "@/dal/finance";
import { can, getT, requireSchool } from "@/lib/context";
import { formatDate, formatMoney } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { page as parsePage, PAGE_SIZE } from "@/lib/validation";

type SP = { q?: string; method?: string; status?: string; page?: string };

export default async function PaymentsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const ctx = await requireSchool(["finance.view", "finance.record_payment"]);
  const t = await getT();
  const sp = await searchParams;
  const page = parsePage(sp.page);
  const { list, total } = await listPayments(ctx, { ...sp, page });
  const params = { q: sp.q, method: sp.method, status: sp.status };
  const filtered = !!(sp.q || sp.method || sp.status);

  return (
    <>
      <PageHeader title={t("nav.payments")} description={t("fin.paymentsHint")} actions={<>
        {can(ctx, "reports.export") && <a className="btn btn-secondary" href="/api/export/payments"><Download className="size-4" aria-hidden />{t("common.exportCsv")}</a>}
        {can(ctx,"finance.record_payment")&&<><Link href="/finance/payments/new" className="btn btn-primary"><Plus className="size-4" aria-hidden />{t("dash.recordPayment")}</Link></>}
        {(can(ctx,"finance.view")||can(ctx,"finance.record_payment"))&&<Link href="/finance/unmatched-payments" className="btn btn-secondary">Unmatched review</Link>}
      </>} />
      <Section>
        <form method="get" className="flex flex-col gap-3 border-b border-line p-4 sm:flex-row">
          <div className="relative flex-1"><label className="sr-only" htmlFor="q">{t("common.search")}</label><Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" aria-hidden />
            <input id="q" name="q" defaultValue={sp.q} placeholder={t("fin.searchPayments")} className="input pl-9" /></div>
          <select name="method" aria-label={t("fin.method")} defaultValue={sp.method ?? ""} className="input sm:w-44"><option value="">{t("fin.allMethods")}</option>{PAYMENT_METHODS.map((x) => <option key={x} value={x}>{t(`method.${x}` as Key)}</option>)}</select>
          <select name="status" aria-label={t("common.status")} defaultValue={sp.status ?? ""} className="input sm:w-40"><option value="">{t("common.allStatuses")}</option><option value="confirmed">{t("status.confirmed")}</option><option value="reversed">{t("status.reversed")}</option><option value="unverified">{t("fin.unverified")}</option></select>
          <div className="flex gap-2"><button className="btn btn-primary" type="submit">{t("common.filter")}</button>{filtered && <Link href="/finance/payments" className="btn btn-secondary">{t("common.clear")}</Link>}</div>
        </form>
        {list.length === 0 ? <EmptyState title={filtered ? t("common.noResults") : t("dash.noPayments")} description={filtered ? t("common.noResultsHint") : t("fin.noPaymentsHint")} /> : (
          <>
            <div className="overflow-x-auto"><table className="data-table stack"><caption className="sr-only">{t("nav.payments")}</caption>
              <thead><tr><th>{t("fin.receiptNo")}</th><th>{t("stu.student")}</th><th>{t("common.date")}</th><th>{t("fin.method")}</th><th>{t("fin.reference")}</th><th className="right">{t("fin.amount")}</th><th>{t("common.status")}</th></tr></thead>
              <tbody>{list.map((p) => (
                <tr key={p.id}><td data-label={t("fin.receiptNo")} className="num text-[13px]"><Link className="font-medium hover:text-brand" href={`/finance/payments/${p.id}`}>{p.receipt_number}</Link></td>
                  <td data-label={t("stu.student")}>{p.first_name} {p.last_name}</td><td data-label={t("common.date")} className="num text-[13px]">{formatDate(p.received_on, ctx.settings.dateFormat, ctx.lang)}</td>
                  <td data-label={t("fin.method")}>{t(`method.${p.method}` as Key)}</td><td data-label={t("fin.reference")} className="num text-[13px]">{p.reference ?? "—"}</td>
                  <td data-label={t("fin.amount")} className="right num font-medium">{formatMoney(p.amount, p.currency.trim(), ctx.lang)}</td><td data-label={t("common.status")}><StatusBadge status={p.status} t={t} />{p.status === "confirmed" && <span className={`badge ml-1.5 ${p.verified ? "badge-success" : "badge-warning"}`}>{p.verified ? t("fin.verified") : t("fin.unverified")}</span>}</td></tr>))}
              </tbody></table></div>
            <Pagination page={page} total={total} pageSize={PAGE_SIZE} params={params} basePath="/finance/payments" t={t} />
          </>)}
      </Section>
    </>
  );
}


