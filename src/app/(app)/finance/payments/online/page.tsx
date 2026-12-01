import { notFound } from "next/navigation";
import { onlinePaymentsEnabled } from "@/lib/flags";
import Link from "next/link";
import { Plus, Search } from "lucide-react";
import { OrderStatusBadge } from "@/components/payments/OrderStatus";
import { EmptyState, Metric, PageHeader, Pagination, Section } from "@/components/ui/Blocks";
import { gatewayConfig, listOnlineOrders, ORDER_STATUSES } from "@/dal/payments";
import { can, getT, requireSchool } from "@/lib/context";
import { formatDate, formatMoney } from "@/lib/format";
import { makePaymentsT } from "@/lib/i18n/payments";
import { page as parsePage, PAGE_SIZE } from "@/lib/validation";

type SP = { q?: string; status?: string; page?: string };

export default async function OnlinePaymentsPage({ searchParams }: { searchParams: Promise<SP> }) {
  if (!onlinePaymentsEnabled()) notFound();
  const ctx = await requireSchool(["finance.view", "finance.record_payment"]);
  const t = await getT();
  const tp = makePaymentsT(ctx.lang);
  const sp = await searchParams;
  const page = parsePage(sp.page);
  const gw = await gatewayConfig(ctx);
  const { list, total, today, month } = await listOnlineOrders(ctx, { ...sp, page });
  const params = { q: sp.q, status: sp.status };
  const filtered = !!(sp.q || sp.status);

  return (
    <>
      <PageHeader title={tp("pon.title")} description={tp("pon.subtitle")} actions={
        can(ctx, "finance.record_payment") ? <Link href="/finance/payments/online/new" className="btn btn-primary"><Plus className="size-4" aria-hidden />{tp("pon.new")}</Link> : undefined
      } />
      {!gw && (
        <div className="mb-4 rounded-lg bg-warning-soft p-4 text-[13.5px] text-warning">
          <p className="font-semibold">{tp("pon.notConfigured")}</p>
          <p className="mt-1">{tp("pon.notConfiguredHint")}</p>
          {can(ctx, "settings.manage") && <Link href="/settings/payments" className="mt-2 inline-block font-medium underline">{tp("pset.title")} →</Link>}
        </div>
      )}
      {gw && !gw.is_active && (
        <div className="mb-4 rounded-lg bg-warning-soft p-4 text-[13.5px] font-medium text-warning">{tp("pon.gatewayInactive")}</div>
      )}
      <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Metric index={0} label={tp("pon.today")} value={formatMoney(today, ctx.settings.currency, ctx.lang)} />
        <Metric index={1} label={tp("pon.monthCol")} value={formatMoney(month, ctx.settings.currency, ctx.lang)} />
        <Metric index={2} label={tp("pstat.paid")} value={String(total)} />
      </div>
      <Section>
        <form method="get" className="flex flex-col gap-3 border-b border-line p-4 sm:flex-row">
          <div className="relative flex-1"><label className="sr-only" htmlFor="q">{t("common.search")}</label><Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" aria-hidden />
            <input id="q" name="q" defaultValue={sp.q} placeholder={tp("pon.search")} className="input pl-9" /></div>
          <select name="status" aria-label={t("common.status")} defaultValue={sp.status ?? ""} className="input sm:w-48"><option value="">{t("common.allStatuses")}</option>{ORDER_STATUSES.map((s) => <option key={s} value={s}>{tp(`pstat.${s}`)}</option>)}</select>
          <div className="flex gap-2"><button className="btn btn-primary" type="submit">{t("common.filter")}</button>{filtered && <Link href="/finance/payments/online" className="btn btn-secondary">{t("common.clear")}</Link>}</div>
        </form>
        {list.length === 0 ? <EmptyState title={filtered ? t("common.noResults") : tp("pon.empty")} description={filtered ? t("common.noResultsHint") : tp("pon.emptyHint")} /> : (
          <>
            <div className="overflow-x-auto"><table className="data-table stack"><caption className="sr-only">{tp("pon.title")}</caption>
              <thead><tr><th>{tp("pon.orderNo")}</th><th>{tp("pon.studentCol")}</th><th>{tp("pon.buyer")}</th><th>{tp("pon.createdCol")}</th><th className="right">{tp("pon.amountCol")}</th><th>{tp("pon.statusCol")}</th></tr></thead>
              <tbody>{list.map((o) => (
                <tr key={o.order_id}>
                  <td data-label={tp("pon.orderNo")} className="num text-[13px]"><Link className="font-medium hover:text-brand" href={`/finance/payments/online/${o.order_id}`}>{o.order_id}</Link></td>
                  <td data-label={tp("pon.studentCol")}>{o.first_name} {o.last_name}</td>
                  <td data-label={tp("pon.buyer")}>{o.buyer_name ?? o.buyer_phone ?? "—"}</td>
                  <td data-label={tp("pon.createdCol")} className="num text-[13px]">{formatDate(o.initiated_at.toISOString().slice(0, 10), ctx.settings.dateFormat, ctx.lang)}</td>
                  <td data-label={tp("pon.amountCol")} className="right num font-medium">{formatMoney(o.amount, o.currency.trim(), ctx.lang)}</td>
                  <td data-label={tp("pon.statusCol")}><OrderStatusBadge status={o.status} lang={ctx.lang} /></td>
                </tr>))}
              </tbody></table></div>
            <Pagination page={page} total={total} pageSize={PAGE_SIZE} params={params} basePath="/finance/payments/online" t={t} />
          </>)}
      </Section>
    </>
  );
}
