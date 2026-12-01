import { onlinePaymentsEnabled } from "@/lib/flags";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ExternalLink, RefreshCw, Send } from "lucide-react";
import { CopyField } from "@/components/payments/CopyField";
import { OrderStatusBadge } from "@/components/payments/OrderStatus";
import { ActionForm, FormSection, SubmitButton, TextField } from "@/components/ui/Form";
import { ConfirmSubmit } from "@/components/ui/ConfirmSubmit";
import { EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { onlineOrderDetail } from "@/dal/payments";
import { getT, requireSchool } from "@/lib/context";
import { appOrigin } from "@/lib/payments/gateway";
import { formatDate, formatMoney } from "@/lib/format";
import { makePaymentsT } from "@/lib/i18n/payments";
import { cancelOnlineOrderAction, sendUssdPromptAction, syncOrderAction } from "../actions";

function dt(d: Date | null, lang: "en" | "sw") {
  if (!d) return "—";
  return `${formatDate(d.toISOString().slice(0, 10), "d MMM yyyy", lang)} ${d.toISOString().slice(11, 16)}`;
}

export default async function OnlineOrderDetailPage({ params }: { params: Promise<{ orderId: string }> }) {
  if (!onlinePaymentsEnabled()) notFound();
  const ctx = await requireSchool(["finance.view", "finance.record_payment"]);
  const t = await getT();
  const tp = makePaymentsT(ctx.lang);
  const { orderId } = await params;
  const detail = await onlineOrderDetail(ctx, orderId);
  if (!detail) notFound();
  const { order, events } = detail;
  const origin = await appOrigin();
  const payUrl = `${origin}/pay/${order.public_token}`;
  const open = order.status === "pending" || order.status === "processing";
  const studentName = [order.first_name, order.middle_name, order.last_name].filter(Boolean).join(" ");

  return (
    <>
      <PageHeader title={tp("pod.title")} description={order.order_id} actions={<OrderStatusBadge status={order.status} lang={ctx.lang} />} />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Section className="lg:col-span-2">
          <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
            <div><dt className="text-[12px] font-medium text-muted">{tp("pod.student")}</dt>
              <dd><Link className="font-medium hover:text-brand" href={`/students/${order.student_id}`}>{studentName}</Link></dd></div>
            <div><dt className="text-[12px] font-medium text-muted">{t("stu.admissionNo")}</dt><dd className="num text-[13px]">{order.admission_number}</dd></div>
            {order.invoice_number && <div><dt className="text-[12px] font-medium text-muted">{tp("pod.invoice")}</dt><dd className="num text-[13px]">{order.invoice_number}</dd></div>}
            <div><dt className="text-[12px] font-medium text-muted">{tp("ponw.amount")}</dt>
              <dd className="num font-semibold">{formatMoney(order.amount, order.currency.trim(), ctx.lang)}</dd></div>
            {order.buyer_name && <div><dt className="text-[12px] font-medium text-muted">{tp("pod.buyer")}</dt><dd>{order.buyer_name}</dd></div>}
            {order.buyer_phone && <div><dt className="text-[12px] font-medium text-muted">{t("common.phone")}</dt><dd className="num text-[13px]">{order.buyer_phone}</dd></div>}
            {order.buyer_email && <div><dt className="text-[12px] font-medium text-muted">{t("common.email")}</dt><dd className="text-[13px]">{order.buyer_email}</dd></div>}
            {order.gateway_reference && <div><dt className="text-[12px] font-medium text-muted">{tp("pod.reference")}</dt><dd className="num text-[13px]">{order.gateway_reference}{order.gateway_transid ? ` · ${order.gateway_transid}` : ""}</dd></div>}
            <div><dt className="text-[12px] font-medium text-muted">{tp("pod.initiatedBy")}</dt><dd>{order.initiated_by_name ?? "—"} · {dt(order.initiated_at, ctx.lang)}</dd></div>
            <div><dt className="text-[12px] font-medium text-muted">{tp("pod.lastCheck")}</dt><dd>{dt(order.last_checked_at, ctx.lang)}</dd></div>
            {order.settled_at && <div><dt className="text-[12px] font-medium text-muted">{tp("pod.settledAt")}</dt><dd>{dt(order.settled_at, ctx.lang)}</dd></div>}
            {order.closed_at && <div><dt className="text-[12px] font-medium text-muted">{tp("pod.closedAt")}</dt><dd>{dt(order.closed_at, ctx.lang)}{order.close_reason ? ` · ${order.close_reason}` : ""}</dd></div>}
            {order.payment_id && order.receipt_number && (
              <div><dt className="text-[12px] font-medium text-muted">{tp("pod.receipt")}</dt>
                <dd><Link className="num font-medium text-[13px] hover:text-brand" href={`/finance/payments/${order.payment_id}`}>{order.receipt_number} →</Link></dd></div>
            )}
          </dl>
        </Section>

        <div className="space-y-4">
          <Section>
            <FormSection title={tp("pod.shareTitle")} description={tp("pod.shareHint")}>
              <CopyField value={payUrl} copyLabel={tp("pod.copy")} copiedLabel={tp("pod.copied")} failLabel={tp("pod.copyFail")} />
              <div className="mt-3 flex flex-wrap gap-2">
                <a href={payUrl} rel="noopener noreferrer" className="btn btn-secondary"><ExternalLink className="size-4" aria-hidden />{tp("pod.openPage")}</a>
                {order.payment_url && <a href={order.payment_url} rel="noopener noreferrer" className="btn btn-secondary"><ExternalLink className="size-4" aria-hidden />{tp("pod.openCheckout")}</a>}
              </div>
            </FormSection>
          </Section>

          {open && (
            <Section title={t("common.actions")}>
              <div className="space-y-4">
                <ActionForm action={syncOrderAction} className="space-y-3">
                  <input type="hidden" name="order_id" value={order.order_id} />
                  <SubmitButton variant="secondary"><RefreshCw className="size-4" aria-hidden />{tp("pod.syncBtn")}</SubmitButton>
                </ActionForm>
                {order.buyer_phone && (
                  <ActionForm action={sendUssdPromptAction} className="space-y-3">
                    <input type="hidden" name="order_id" value={order.order_id} />
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
                      <TextField name="phone" label={tp("ponw.buyerPhone")} defaultValue={order.buyer_phone} inputMode="tel" autoComplete="off" hint={tp("pod.ussdHint")} />
                      <SubmitButton variant="primary"><Send className="size-4" aria-hidden />{tp("pod.ussdBtn")}</SubmitButton>
                    </div>
                  </ActionForm>
                )}
                <ActionForm action={cancelOnlineOrderAction} className="space-y-3">
                  <input type="hidden" name="order_id" value={order.order_id} />
                  <ConfirmSubmit
                    fields={[{ name: "reason", label: tp("pod.closedReason") }]}
                    title={tp("pod.cancelTitle")} description={tp("pod.cancelHint")}
                    reviewLabel={t("fin.review")} confirmLabel={tp("pod.confirmCancel")} cancelLabel={t("common.cancel")} />
                </ActionForm>
              </div>
            </Section>
          )}
        </div>
      </div>

      <Section title={tp("pod.events")} className="mt-4">
        {events.length === 0 ? <EmptyState title={t("common.noResults")} description={t("common.noResultsHint")} /> : (
          <div className="overflow-x-auto"><table className="data-table stack"><caption className="sr-only">{tp("pod.events")}</caption>
            <thead><tr><th>{t("common.date")}</th><th>{tp("pod.event")}</th><th>{tp("pod.result")}</th><th>{t("common.description")}</th></tr></thead>
            <tbody>{events.map((e) => (
              <tr key={e.id}>
                <td data-label={t("common.date")} className="num text-[13px] whitespace-nowrap">{dt(e.created_at, ctx.lang)}</td>
                <td data-label={tp("pod.event")}><span className="badge badge-neutral">{e.kind}</span></td>
                <td data-label={tp("pod.result")} className="text-[13px]">{e.result ?? "—"}</td>
                <td data-label={t("common.description")} className="num max-w-[380px] truncate text-[12px] text-muted" title={JSON.stringify(e.payload)}>{JSON.stringify(e.payload)}</td>
              </tr>))}
            </tbody></table></div>
        )}
      </Section>
    </>
  );
}
