import Link from "next/link";
import { ConfirmSubmit } from "@/components/ui/ConfirmSubmit";
import { ActionForm, IdempotencyKey, SelectField, TextField } from "@/components/ui/Form";
import { PageHeader } from "@/components/ui/Blocks";
import { paymentFormData, PAYMENT_METHODS } from "@/dal/finance";
import { getT, requireSchool } from "@/lib/context";
import { formatMoney, todayIn } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { recordPaymentAction } from "../../actions";

export default async function NewPaymentPage({ searchParams }: { searchParams: Promise<{ student?: string }> }) {
  const ctx = await requireSchool("finance.record_payment");
  const t = await getT();
  const sp = await searchParams;
  const { students, invoices } = await paymentFormData(ctx, sp.student);
  const today = todayIn(ctx.settings.timezone);
  const cur = ctx.settings.currency;

  return (
    <>
      <PageHeader title={t("dash.recordPayment")} description={t("fin.recordHint")} />
      <ActionForm action={recordPaymentAction} className="panel mx-auto max-w-3xl p-6 sm:p-8">
        <IdempotencyKey />
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <SelectField name="student_id" label={t("stu.student")} required placeholder={t("common.select")} defaultValue={sp.student}
              options={students.map((s) => ({ value: s.id, label: `${s.first_name} ${s.last_name} · ${s.admission_number} · ${formatMoney(s.balance, cur, ctx.lang)}` }))} hint={t("fin.studentOwingHint")} />
          </div>
          <TextField name="amount" label={`${t("fin.amount")} (${cur})`} required inputMode="decimal" autoComplete="off" hint={t("fin.amountHint")} />
          <TextField name="received_on" type="date" label={t("fin.receivedOn")} required defaultValue={today} max={today} />
          <SelectField name="method" label={t("fin.method")} required defaultValue="cash" options={PAYMENT_METHODS.map((x) => ({ value: x, label: t(`method.${x}` as Key) }))} />
          <TextField name="reference" label={t("fin.reference")} hint={t("fin.referenceHint")} maxLength={100} autoComplete="off" />
          <TextField name="payer_name" label={t("fin.payerName")} maxLength={160} />
          {/* S2-055: only needed when the date is before today; the database refuses a late
              entry that does not say why. */}
          <div className="sm:col-span-2">
            <TextField name="backdate_reason" label={t("fin.lateReason")} hint={t("fin.lateReasonHint")} maxLength={300} />
          </div>
          <SelectField name="invoice_id" label={t("fin.allocateTo")} placeholder={t("fin.autoAllocate")} hint={t("fin.allocateHint")}
            options={invoices.map((i) => ({ value: i.invoice_id, label: `${i.invoice_number} · ${formatMoney(i.balance, cur, ctx.lang)}` }))} />
        </div>
        <div className="mt-6 flex justify-end gap-2 border-t border-line pt-5">
          <Link href="/finance/payments" className="btn btn-secondary">{t("common.cancel")}</Link>
          <ConfirmSubmit
            fields={[{ name: "student_id", label: t("stu.student") }, { name: "amount", label: `${t("fin.amount")} (${cur})` }, { name: "method", label: t("fin.method") }, { name: "reference", label: t("fin.reference") }, { name: "received_on", label: t("fin.receivedOn") }, { name: "invoice_id", label: t("fin.allocateTo") }]}
            title={t("fin.confirmTitle")} description={t("fin.confirmHint")} reviewLabel={t("fin.review")} confirmLabel={t("fin.confirmRecord")} cancelLabel={t("common.cancel")} />
        </div>
      </ActionForm>
    </>
  );
}

