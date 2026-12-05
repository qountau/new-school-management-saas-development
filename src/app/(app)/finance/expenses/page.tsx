import { Plus } from "lucide-react";
import { StatusBadge } from "@/components/ui/Badge";
import { ActionDialog } from "@/components/ui/dialog";
import { SelectField, TextAreaField, TextField } from "@/components/ui/Form";
import { EmptyState, PageHeader, Pagination, Section } from "@/components/ui/Blocks";
import { expenseData } from "@/dal/finance";
import { can, getT, requireSchool } from "@/lib/context";
import { formatDate, formatMoney, todayIn } from "@/lib/format";
import { page as parsePage, PAGE_SIZE } from "@/lib/validation";
import { createExpenseAction, createExpenseCategoryAction, decideExpenseAction, voidApprovedExpenseAction } from "../actions";

export default async function ExpensesPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const ctx = await requireSchool(["finance.view", "finance.manage_expenses"]);
  const t = await getT();
  const page = parsePage((await searchParams).page);
  const d = await expenseData(ctx, page);
  const manage = can(ctx, "finance.manage_expenses");
  // S2-069: deciding an expense needs the approving permission AND a different person.
  const approver = can(ctx, "finance.approve_expense");
  const canDecide = (recordedBy: string) => approver && recordedBy !== ctx.userId;
  // S2-072: correcting an APPROVED expense is the owner's act, never the recorder's, and only
  // inside an open month -- a closed month's spend is immutable (decide_expense refuses too).
  const corrector = can(ctx, "finance.void_approved_expense");
  const canCorrect = (recordedBy: string, incurredOn: string) =>
    corrector && recordedBy !== ctx.userId &&
    !d.closedPeriods.some((p) => p.period_year === Number(incurredOn.slice(0, 4)) && p.period_month === Number(incurredOn.slice(5, 7)));
  const today = todayIn(ctx.settings.timezone);
  const plus = (l: string) => <><Plus className="size-4" aria-hidden />{l}</>;

  return (
    <>
      <PageHeader title={t("nav.expenses")} description={t("fin.expensesHint")} actions={manage && (
        <>
          <ActionDialog action={createExpenseCategoryAction} title={t("fin.addExpenseCategory")} trigger={plus(t("fin.addExpenseCategory"))} submitLabel={t("common.save")}><TextField name="name" label={t("common.name")} required placeholder="Utilities" /></ActionDialog>
          {d.categories.length > 0 && (
            <ActionDialog action={createExpenseAction} title={t("fin.addExpense")} trigger={plus(t("fin.addExpense"))} submitLabel={t("common.save")} triggerClassName="btn btn-primary btn-sm">
              <SelectField name="category_id" label={t("fin.category")} required placeholder={t("common.select")} options={d.categories.map((c) => ({ value: c.id, label: c.name }))} />
              <TextField name="description" label={t("common.description")} required maxLength={300} />
              <TextField name="vendor" label={t("fin.vendor")} maxLength={160} />
              <div className="grid gap-4 sm:grid-cols-2"><TextField name="amount" label={`${t("fin.amount")} (${ctx.settings.currency})`} required inputMode="decimal" /><TextField name="incurred_on" type="date" label={t("common.date")} required defaultValue={today} max={today} /></div>
              {/* S2-055: required by the database when the date is before today. */}
              <TextField name="backdate_reason" label={t("fin.lateReason")} hint={t("fin.lateReasonHint")} maxLength={300} />
            </ActionDialog>)}
        </>)} />
      <Section>
        {d.list.length === 0 ? <EmptyState title={t("fin.noExpenses")} description={d.categories.length === 0 ? t("fin.noExpenseCategories") : t("fin.noExpensesHint")} /> : (
          <>
            <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("common.date")}</th><th>{t("common.description")}</th><th>{t("fin.category")}</th><th>{t("fin.vendor")}</th><th className="right">{t("fin.amount")}</th><th>{t("common.status")}</th>{manage && <th className="right"><span className="sr-only">{t("common.actions")}</span></th>}</tr></thead>
              <tbody>{d.list.map((e) => (
                <tr key={e.id} className={e.status === "voided" ? "text-muted line-through decoration-muted/40" : ""}>
                  <td data-label={t("common.date")} className="num text-[13px]">{formatDate(e.incurred_on, ctx.settings.dateFormat, ctx.lang)}</td><td data-label={t("common.description")} className="font-medium">{e.description}</td>
                  <td data-label={t("fin.category")}>{e.category}</td><td data-label={t("fin.vendor")}>{e.vendor ?? "—"}</td><td data-label={t("fin.amount")} className="right num">{formatMoney(e.amount, e.currency.trim(), ctx.lang)}</td>
                  <td data-label={t("common.status")}><StatusBadge status={e.status} t={t} /></td>
                  {(manage || approver) && <td data-label="" className="right">
                    {e.status === "pending" && canDecide(e.recorded_by) && (<>
                      <ActionDialog action={decideExpenseAction} title={t("fin.approveExpense")} trigger={t("fin.approveExpense")} submitLabel={t("fin.approveExpense")} triggerClassName="btn btn-primary btn-sm">
                        <input type="hidden" name="id" value={e.id} /><input type="hidden" name="decision" value="approved" />
                        <p className="text-[13px] text-muted">{formatMoney(e.amount, e.currency.trim(), ctx.lang)} — {e.description}{e.recorder_name && ` · ${t("fin.approveHint")} ${e.recorder_name}`}</p>
                      </ActionDialog>
                      <ActionDialog action={decideExpenseAction} variant="danger" title={t("fin.rejectExpense")} trigger={t("fin.rejectExpense")} submitLabel={t("fin.rejectExpense")} triggerClassName="btn btn-ghost btn-sm">
                        <input type="hidden" name="id" value={e.id} /><input type="hidden" name="decision" value="rejected" />
                        <TextAreaField name="note" label={t("fin.rejectReason")} required maxLength={300} />
                      </ActionDialog>
                    </>)}
                    {e.status === "pending" && !canDecide(e.recorded_by) && (
                      <span className="text-xs text-muted">{e.recorded_by === ctx.userId ? t("fin.cannotApproveOwn") : t("fin.awaitingApproval")}</span>)}
                    {e.status === "approved" && canCorrect(e.recorded_by, e.incurred_on) && (
                      <ActionDialog action={voidApprovedExpenseAction} variant="danger" title={t("fin.voidExpense")} trigger={t("fin.voidExpense")} submitLabel={t("fin.voidExpense")} triggerClassName="btn btn-ghost btn-sm">
                        <input type="hidden" name="id" value={e.id} />
                        <p className="text-[13px] text-muted">{formatMoney(e.amount, e.currency.trim(), ctx.lang)} — {e.description}</p>
                        <p className="text-[13px] text-muted">{t("fin.voidApprovedHint")}</p>
                        <TextAreaField name="reason" label={t("fin.voidReasonPrompt")} required maxLength={300} />
                      </ActionDialog>)}
                  </td>}
                </tr>))}
              </tbody></table></div>
            <Pagination page={page} total={d.total} pageSize={PAGE_SIZE} params={{}} basePath="/finance/expenses" t={t} />
          </>)}
      </Section>
    </>
  );
}

