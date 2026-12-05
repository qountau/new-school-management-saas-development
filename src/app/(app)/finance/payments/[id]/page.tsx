import Link from "next/link";
import { notFound } from "next/navigation";
import { StatusBadge } from "@/components/ui/Badge";
import { ActionDialog } from "@/components/ui/dialog";
import { SelectField, TextAreaField, TextField } from "@/components/ui/Form";
import { PrintButton } from "@/components/ui/PrintButton";
import { receiptData } from "@/dal/finance";
import { can, getT, requireSchool } from "@/lib/context";
import { formatDate, formatDateTime, formatMoney, formatPhone, fullName } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { reversePaymentAction, verifyPaymentAction } from "../../actions";
import { paymentVerification } from "@/dal/finance";

export default async function ReceiptPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireSchool();
  const t = await getT();
  const { id } = await params;
  const data = (await receiptData(ctx, id)) ?? notFound();
  const { p, allocations, school } = data;
  const cur = p.currency.trim();
  const verification = await paymentVerification(ctx, p.id);
  const m = (v: string) => formatMoney(v, cur, ctx.lang);
  const df = ctx.settings.dateFormat;

  return (
    <>
      <div className="no-print mb-6 flex flex-wrap items-center justify-between gap-3">
        <Link href={can(ctx, "finance.view") ? "/finance/payments" : "/dashboard"} className="btn btn-ghost">← {t("common.back")}</Link>
        <div className="flex gap-2">
          <PrintButton label={t("fin.print")} />
          {p.status === "confirmed" && !verification && can(ctx, "finance.approve_refund") && (
            <ActionDialog action={verifyPaymentAction} title={t("fin.verifyTitle")} description={t("fin.verifyHint")} trigger={t("fin.verify")} submitLabel={t("fin.verify")} triggerClassName="btn btn-primary">
              <input type="hidden" name="payment_id" value={p.id} />
              <TextAreaField name="note" label={t("fin.verifyNote")} maxLength={300} />
            </ActionDialog>)}
          {p.status === "confirmed" && can(ctx, "finance.approve_refund") && (
            <ActionDialog action={reversePaymentAction} variant="danger" title={t("fin.reverseTitle")} description={t("fin.reverseHint")} trigger={t("fin.reverse")} submitLabel={t("fin.reverse")} triggerClassName="btn btn-secondary text-danger">
              <input type="hidden" name="payment_id" value={p.id} />
              <SelectField name="kind" label={t("fin.reverseKind")} required defaultValue="reversal" options={[{ value: "reversal", label: t("fin.kind.reversal") }, { value: "refund", label: t("fin.kind.refund") }]} />
              <TextField name="provider_reference" label={t("fin.refundReference")} hint={t("fin.refundReferenceHint")} maxLength={120} />
              <TextAreaField name="reason" label={t("att.reason")} required maxLength={300} />
            </ActionDialog>)}
        </div>
      </div>
      <article className="panel print-area mx-auto max-w-2xl p-8 sm:p-10" aria-label={t("fin.receipt")}>
        <header className="flex items-start justify-between gap-6 border-b border-line pb-6">
          <div>
            <h1 className="text-[20px]">{school?.name}</h1>
            <p className="mt-1 text-[13px] text-muted">{[school?.address, school?.region].filter(Boolean).join(", ")}</p>
            <p className="text-[13px] text-muted">{[formatPhone(school?.phone), school?.email].filter((x) => x && x !== "—").join(" · ")}</p>
          </div>
          <div className="text-right"><p className="text-[12px] font-medium uppercase tracking-[0.08em] text-muted">{t("fin.receipt")}</p><p className="num mt-1 text-[16px] font-medium">{p.receipt_number}</p></div>
        </header>
        {p.status === "reversed" && (
          <div role="status" className="mt-6 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-[13.5px] text-danger">
            <strong>{t(p.reversal_kind === "refund" ? "fin.kind.refund" : "fin.kind.reversal")}</strong> — {p.reversal_reason}
          </div>)}
        <dl className="mt-6 grid gap-x-8 gap-y-4 text-[13.5px] sm:grid-cols-2">
          <div><dt className="text-muted">{t("fin.receivedFrom")}</dt><dd className="mt-0.5 font-medium">{p.payer_name ?? "—"}</dd></div>
          <div><dt className="text-muted">{t("stu.student")}</dt><dd className="mt-0.5 font-medium">{fullName(p)} <span className="num text-muted">({p.admission_number})</span></dd></div>
          <div><dt className="text-muted">{t("fin.receivedOn")}</dt><dd className="num mt-0.5">{formatDate(p.received_on, df, ctx.lang)}</dd></div>
          <div><dt className="text-muted">{t("fin.method")}</dt><dd className="mt-0.5">{t(`method.${p.method}` as Key)}{p.reference ? <span className="num text-muted"> · {p.reference}</span> : null}</dd></div>
          <div><dt className="text-muted">{t("common.status")}</dt><dd className="mt-0.5"><StatusBadge status={p.status} t={t} /></dd></div>
          <div><dt className="text-muted">{t("fin.verification")}</dt><dd className="mt-0.5">{verification ? <span className="badge badge-success">{t("fin.verified")}</span> : <span className="badge badge-warning">{t("fin.notVerifiedYet")}</span>}{verification?.verified_by_name ? <span className="text-muted"> · {verification.verified_by_name}</span> : null}</dd></div>
          <div><dt className="text-muted">{t("fin.issuedAt")}</dt><dd className="num mt-0.5">{formatDateTime(p.issued_at, df, ctx.lang, ctx.settings.timezone)}</dd></div>
        </dl>
        <table className="data-table mt-8"><thead><tr><th>{t("fin.appliedTo")}</th><th className="right">{t("fin.amount")}</th></tr></thead>
          <tbody>{allocations.map((a) => <tr key={a.invoice_number}><td className="num text-[13px]">{a.invoice_number}</td><td className="right num">{m(a.amount)}</td></tr>)}</tbody></table>
        <div className="mt-4 flex items-center justify-between border-t-2 border-ink pt-4"><span className="text-[14px] font-semibold">{t("fin.totalReceived")}</span><span className="num text-[22px] font-medium">{m(p.amount)}</span></div>
        <p className="mt-8 text-[12px] text-muted">{t("fin.receiptFooter")}</p>
      </article>
    </>
  );
}
