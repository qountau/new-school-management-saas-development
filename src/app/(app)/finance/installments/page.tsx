import { ActionDialog } from "@/components/ui/dialog";
import { SelectField, TextField } from "@/components/ui/Form";
import { EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { installmentSchedules, type InstallmentRow } from "@/dal/installments";
import { can, requireSchool } from "@/lib/context";
import { formatMoney } from "@/lib/format";
import { cancelInstallmentPlanAction, createInstallmentPlanAction } from "./actions";

const STATE_STYLE: Record<InstallmentRow["state"], string> = {
  paid: "bg-green-50 text-green-800",
  partially_paid: "bg-amber-50 text-amber-800",
  overdue: "bg-red-50 text-red-700",
  upcoming: "bg-gray-100 text-gray-700",
};
const STATE_LABEL: Record<InstallmentRow["state"], string> = {
  paid: "Paid", partially_paid: "Partly paid", overdue: "Overdue", upcoming: "Upcoming",
};

export default async function InstallmentsPage() {
  const ctx = await requireSchool(["finance.view", "finance.manage_fees"]);
  const { schedules, candidates } = await installmentSchedules(ctx);
  const manage = can(ctx, "finance.manage_fees");
  const m = (v: string) => formatMoney(v, ctx.settings.currency, ctx.lang);

  const byInvoice = new Map<string, InstallmentRow[]>();
  for (const s of schedules) byInvoice.set(s.invoice_id, [...(byInvoice.get(s.invoice_id) ?? []), s]);

  return (
    <>
      <PageHeader
        title="Installment plans"
        description="Each plan splits one invoice into dated parts that add up exactly to the invoice total. Payments are recorded against the invoice and fill the installments oldest first."
        actions={manage && candidates.length > 0 && (
          <ActionDialog action={createInstallmentPlanAction} title="New installment plan" trigger="New plan" submitLabel="Create plan" triggerClassName="btn btn-primary btn-sm">
            <SelectField name="invoice_id" label="Invoice" required placeholder="Select"
              options={candidates.map((c) => ({ value: c.invoice_id, label: `${c.invoice_number} · ${c.student_name} · balance ${m(c.balance)}` }))} />
            <TextField name="count" type="number" label="Number of installments (2-24)" required defaultValue="3" />
            <TextField name="first_due" type="date" label="First due date" required />
            <TextField name="interval_days" type="number" label="Days between installments" defaultValue="30" />
          </ActionDialog>
        )}
      />
      {byInvoice.size === 0 ? (
        <div className="panel"><EmptyState title="No installment plans yet" description="Create a plan from an open invoice, or choose installments when generating invoices." /></div>
      ) : (
        <div className="space-y-6">
          {[...byInvoice.entries()].map(([invoiceId, parts]) => {
            const head = parts[0];
            return (
              <Section key={invoiceId} title={`${head.invoice_number} · ${head.student_name}`}
                description={`Invoice total ${m(head.invoice_total)} · paid ${m(head.invoice_paid)} · balance ${m(head.invoice_balance)}${Number(head.unscheduled_adjustment) !== 0 ? ` · adjustments outside the schedule ${m(head.unscheduled_adjustment)}` : ""}`}
                actions={manage && (
                  <ActionDialog action={cancelInstallmentPlanAction} title="Cancel installment plan" description="The invoice and its payments are unchanged; only the schedule is removed." trigger="Cancel plan" submitLabel="Cancel plan">
                    <input type="hidden" name="invoice_id" value={invoiceId} />
                  </ActionDialog>
                )}>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-[13.5px]">
                    <thead><tr className="text-muted"><th className="px-5 py-2">#</th><th className="px-5 py-2">Due</th><th className="px-5 py-2 text-right">Amount</th><th className="px-5 py-2 text-right">Paid</th><th className="px-5 py-2 text-right">Outstanding</th><th className="px-5 py-2">Status</th></tr></thead>
                    <tbody>
                      {parts.map((s) => (
                        <tr key={s.id} className="border-t">
                          <td className="px-5 py-2">{s.installment_number}</td>
                          <td className="px-5 py-2">{s.due_on}</td>
                          <td className="px-5 py-2 text-right">{m(s.amount)}</td>
                          <td className="px-5 py-2 text-right">{m(s.paid_towards)}</td>
                          <td className="px-5 py-2 text-right">{m(s.outstanding)}</td>
                          <td className="px-5 py-2"><span className={`rounded px-2 py-0.5 text-xs ${STATE_STYLE[s.state]}`}>{STATE_LABEL[s.state]}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Section>
            );
          })}
        </div>
      )}
    </>
  );
}
