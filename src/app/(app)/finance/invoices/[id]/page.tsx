import Link from "next/link";
import { notFound } from "next/navigation";
import { StatusBadge } from "@/components/ui/Badge";
import { ActionDialog } from "@/components/ui/dialog";
import { SelectField, TextAreaField, TextField } from "@/components/ui/Form";
import { EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { invoiceDetail } from "@/dal/finance";
import { can, getT, requireSchool } from "@/lib/context";
import { formatDate, formatDateTime, formatMoney } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { adjustInvoiceAction, voidInvoiceAction } from "../../actions";

export default async function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireSchool("finance.view");
  const t = await getT();
  const { id } = await params;
  const inv = (await invoiceDetail(ctx, id)) ?? notFound();
  const h = inv.head;
  const m = (v: string) => formatMoney(v, h.currency.trim(), ctx.lang);
  const df = ctx.settings.dateFormat;
  const open = h.status === "issued";
  // S2-C1-01: the server decides this, not the balance. `void_invoice` refuses any invoice
  // that has payment history (reversed payments included), so the button must follow the
  // same fact; gating it on paid_amount === 0 offered a Void that always failed after a refund.
  const canVoid = h.has_payment_history === false;

  return (
    <>
      <PageHeader title={h.invoice_number} description={`${h.first_name} ${h.last_name} · ${h.admission_number}`}
        actions={<>
          <Link href={`/students/${h.student_id}?tab=fees`} className="btn btn-secondary">{t("stu.title")}</Link>
          {open && can(ctx, "finance.manage_fees") && (
            <>
              <ActionDialog action={adjustInvoiceAction} title={t("fin.adjust")} description={t("fin.adjustHint")} trigger={t("fin.adjust")} submitLabel={t("common.save")}>
                <input type="hidden" name="invoice_id" value={h.invoice_id} />
                <SelectField name="kind" label={t("fin.adjustKind")} required placeholder={t("common.select")} options={(["discount", "waiver", "penalty", "correction"] as const).filter((k) => k !== "waiver" || can(ctx, "finance.approve_refund")).map((k) => ({ value: k, label: t(`adj.${k}` as Key) }))} />
                <SelectField name="direction" label={t("fin.direction")} hint={t("fin.directionHint")} defaultValue="decrease" options={[{ value: "decrease", label: t("fin.decrease") }, { value: "increase", label: t("fin.increase") }]} />
                <TextField name="amount" label={`${t("fin.amount")} (${h.currency.trim()})`} required inputMode="decimal" />
                <TextAreaField name="reason" label={t("att.reason")} required maxLength={300} />
              </ActionDialog>
              {canVoid && (
                <ActionDialog action={voidInvoiceAction} variant="danger" title={t("fin.voidInvoice")} description={t("fin.voidHint")} trigger={t("fin.voidInvoice")} submitLabel={t("fin.voidInvoice")} triggerClassName="btn btn-secondary btn-sm text-danger">
                  <input type="hidden" name="invoice_id" value={h.invoice_id} /><TextAreaField name="reason" label={t("att.reason")} required maxLength={300} />
                </ActionDialog>)}
            </>)}
        </>} />
      <div className="grid gap-6 lg:grid-cols-3">
        <Section title={t("fin.lineItems")} className="lg:col-span-2">
          <div className="overflow-x-auto"><table className="data-table"><thead><tr><th>{t("common.description")}</th><th className="right">{t("fin.amount")}</th></tr></thead>
            <tbody>{inv.items.map((i, n) => <tr key={n}><td>{i.description}</td><td className="right num">{m(i.amount)}</td></tr>)}</tbody></table></div>
          {inv.adjustments.length > 0 && (
            <div className="border-t border-line">
              <p className="px-5 pt-4 text-[13px] font-semibold">{t("fin.adjustments")}</p>
              <ul className="divide-y divide-line/70">{inv.adjustments.map((a, n) => (
                <li key={n} className="flex items-start justify-between gap-4 px-5 py-3 text-[13.5px]"><span><span className="font-medium">{t(`adj.${a.kind}` as Key)}</span> <span className="text-muted">· {a.reason}</span><br /><span className="text-[12px] text-muted">{formatDateTime(a.created_at, df, ctx.lang, ctx.settings.timezone)}</span></span>
                  <span className="num font-medium">{a.direction === "decrease" ? "−" : "+"}{m(a.amount)}</span></li>))}
              </ul>
            </div>)}
        </Section>
        <div className="space-y-6">
          <Section title={t("fin.summary")}>
            <dl className="space-y-3 p-5 text-[13.5px]">
              <div className="flex justify-between"><dt className="text-muted">{t("common.status")}</dt><dd><StatusBadge status={h.payment_status} t={t} /></dd></div>
              <div className="flex justify-between"><dt className="text-muted">{t("fin.issuedOn")}</dt><dd className="num">{formatDate(h.issued_on, df, ctx.lang)}</dd></div>
              <div className="flex justify-between"><dt className="text-muted">{t("fin.dueOn")}</dt><dd className="num">{formatDate(h.due_on, df, ctx.lang)}</dd></div>
              <div className="flex justify-between border-t border-line pt-3"><dt className="text-muted">{t("fin.amountDue")}</dt><dd className="num font-medium">{m(h.amount_due)}</dd></div>
              <div className="flex justify-between"><dt className="text-muted">{t("fin.paid")}</dt><dd className="num">{m(h.paid_amount)}</dd></div>
              <div className="flex justify-between border-t border-line pt-3 text-[15px]"><dt className="font-semibold">{t("fin.balance")}</dt><dd className="num font-semibold">{m(h.balance)}</dd></div>
              {h.void_reason && <p className="rounded-md bg-danger-soft p-3 text-[13px] text-danger">{t("fin.voidReason")}: {h.void_reason}</p>}
            </dl>
          </Section>
          <Section title={t("nav.payments")}>
            {inv.payments.length === 0 ? <EmptyState title={t("dash.noPayments")} /> : (
              <ul className="divide-y divide-line/70">{inv.payments.map((p) => (
                <li key={p.payment_id}><Link href={`/finance/payments/${p.payment_id}`} className="flex items-center justify-between gap-2 px-5 py-3 hover:bg-canvas"><span><span className="num block text-[13px] font-medium">{p.receipt_number}</span><span className="text-[12px] text-muted">{formatDate(p.received_on, df, ctx.lang)}</span></span>
                  <span className="flex items-center gap-2">{p.status === "reversed" && <StatusBadge status="reversed" t={t} />}<span className="num text-[13.5px]">{m(p.amount)}</span></span></Link></li>))}
              </ul>)}
          </Section>
        </div>
      </div>
    </>
  );
}
