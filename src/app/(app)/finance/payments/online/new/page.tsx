import { notFound } from "next/navigation";
import { onlinePaymentsEnabled } from "@/lib/flags";
import Link from "next/link";
import { ActionForm, SelectField, SubmitButton, TextField } from "@/components/ui/Form";
import { PageHeader } from "@/components/ui/Blocks";
import { onlineFormData } from "@/dal/payments";
import { getT, requireSchool } from "@/lib/context";
import { formatMoney } from "@/lib/format";
import { makePaymentsT } from "@/lib/i18n/payments";
import { MNO_PROVIDERS } from "@/lib/payments/azampay/config";
import { createOnlineOrderAction } from "../actions";

const PROVIDER_LABELS: Record<string, string> = {
  Airtel: "Airtel Money",
  Tigo: "Tigo Pesa",
  Halopesa: "Halopesa",
  Azampesa: "AzamPesa",
  Mpesa: "M-Pesa (Vodacom)",
};

export default async function NewOnlineOrderPage() {
  if (!onlinePaymentsEnabled()) notFound();
  const ctx = await requireSchool("finance.record_payment");
  const t = await getT();
  const tp = makePaymentsT(ctx.lang);
  const { students, invoices } = await onlineFormData(ctx);
  const cur = ctx.settings.currency;

  return (
    <>
      <PageHeader title={tp("ponw.title")} description={tp("ponw.subtitle")} />
      <ActionForm action={createOnlineOrderAction} className="panel mx-auto max-w-3xl p-6 sm:p-8">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <SelectField name="student_id" label={tp("ponw.student")} required placeholder={t("common.select")}
              options={students.map((s) => ({
                value: s.id,
                label: `${s.first_name} ${s.last_name} · ${s.admission_number} · ${formatMoney(s.balance, cur, ctx.lang)}`,
              }))} hint={tp("ponw.amountHint")} />
          </div>
          <TextField name="amount" label={`${tp("ponw.amount")} (${cur})`} required inputMode="decimal" autoComplete="off" hint={tp("ponw.amountHint")} />
          <SelectField name="invoice_id" label={tp("ponw.invoice")} placeholder={t("fin.autoAllocate")} hint={tp("ponw.invoiceHint")}
            options={invoices.map((i) => ({ value: i.invoice_id, label: `${i.invoice_number} · ${formatMoney(i.balance, cur, ctx.lang)}` }))} />
          <TextField name="buyer_name" label={tp("ponw.buyerName")} maxLength={160} autoComplete="off" hint={tp("ponw.buyerNameHint")} />
          <TextField name="buyer_phone" label={tp("ponw.buyerPhone")} required inputMode="tel" autoComplete="off" placeholder="0712 345 678" hint={tp("ponw.buyerPhoneHint")} />
          <SelectField name="provider" label={tp("ponw.provider")} required placeholder={t("common.select")}
            options={MNO_PROVIDERS.map((p) => ({ value: p, label: PROVIDER_LABELS[p] ?? p }))}
            hint={tp("ponw.providerHint")} />
          <div className="sm:col-span-2">
            <TextField name="buyer_email" label={tp("ponw.buyerEmail")} type="email" autoComplete="off" />
          </div>
        </div>
        <div className="mt-6 flex justify-end gap-2 border-t border-line pt-5">
          <Link href="/finance/payments/online" className="btn btn-secondary">{t("common.cancel")}</Link>
          <SubmitButton>{tp("ponw.submit")}</SubmitButton>
        </div>
      </ActionForm>
    </>
  );
}
