import { Plus } from "lucide-react";
import { ActionDialog } from "@/components/ui/dialog";
import { SelectField, TextField } from "@/components/ui/Form";
import { EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { feeSetup, invoicingSettings } from "@/dal/finance";
import { can, getT, requireSchool } from "@/lib/context";
import { formatMoney } from "@/lib/format";
import { addFeeItemAction, createCategoryAction, createStructureAction, generateInvoicesAction, generateTermInvoicesAction, saveInvoicingSettingsAction } from "../actions";

export default async function FeesPage() {
  const ctx = await requireSchool(["finance.view", "finance.manage_fees"]);
  const t = await getT();
  const [d, inv] = await Promise.all([feeSetup(ctx), invoicingSettings(ctx)]);
  const manage = can(ctx, "finance.manage_fees");
  const m = (v: string) => formatMoney(v, ctx.settings.currency, ctx.lang);
  const plus = (l: string) => <><Plus className="size-4" aria-hidden />{l}</>;

  return (
    <>
      <PageHeader title={t("fin.fees")} description={t("fin.feesHint")} actions={manage && (
        <>
          <ActionDialog action={saveInvoicingSettingsAction} title={t("fin.invoicingSettings")} trigger={t("fin.invoicingSettings")} submitLabel={t("common.save")}>
            <label className="flex items-start gap-3 text-[14px]"><input type="checkbox" name="auto" defaultChecked={inv.auto_invoicing} className="mt-1 size-4" /><span><span className="font-medium">{t("fin.autoInvoicing")}</span><span className="mt-0.5 block text-[12.5px] text-muted">{t("fin.autoInvoicingHint")}</span></span></label>
            <TextField name="due_days" type="number" label={t("fin.invoiceDueDays")} required defaultValue={String(inv.invoice_due_days)} hint={t("fin.invoiceDueDaysHint")} />
          </ActionDialog>
          {d.terms.length > 0 && d.structures.length > 0 && (
            <ActionDialog action={generateTermInvoicesAction} title={t("fin.generateAll")} description={t("fin.generateAllHint")} trigger={t("fin.generateAll")} submitLabel={t("fin.generate")}>
              <SelectField name="term_id" label={t("acad.term")} required placeholder={t("common.select")} options={d.terms.map((x) => ({ value: x.id, label: `${x.year_name} – ${x.name}` }))} />
            </ActionDialog>)}
          <ActionDialog action={createCategoryAction} title={t("fin.addCategory")} trigger={plus(t("fin.addCategory"))} submitLabel={t("common.save")}>
            <TextField name="name" label={t("common.name")} required placeholder="Tuition" /><TextField name="code" label={t("acad.code")} maxLength={20} />
          </ActionDialog>
          {d.years.length > 0 && (
            <ActionDialog action={createStructureAction} title={t("fin.addStructure")} trigger={plus(t("fin.addStructure"))} submitLabel={t("common.save")} triggerClassName="btn btn-primary btn-sm">
              <TextField name="name" label={t("common.name")} required placeholder="Standard 1 – 2026" />
              <SelectField name="academic_year_id" label={t("acad.year")} required placeholder={t("common.select")} options={d.years.map((y) => ({ value: y.id, label: y.name }))} />
              <SelectField name="class_id" label={t("stu.class")} placeholder={t("stu.allClasses")} options={d.classes.map((c) => ({ value: c.id, label: c.name }))} hint={t("fin.structureClassHint")} />
            </ActionDialog>)}
        </>)} />
      {d.structures.length === 0 ? <div className="panel"><EmptyState title={t("fin.noStructures")} description={d.years.length === 0 ? t("fin.noYearHint") : t("fin.noStructuresHint")} /></div> : (
        <div className="space-y-6">
          {d.structures.map((s) => (
            <Section key={s.id} title={s.name} description={`${s.year_name} · ${s.class_name ?? t("stu.allClasses")} · ${s.currency}`}
              actions={manage && (
                <span className="flex gap-2">
                  <ActionDialog action={addFeeItemAction} title={t("fin.addItem")} trigger={t("fin.addItem")} submitLabel={t("common.save")}>
                    <input type="hidden" name="fee_structure_id" value={s.id} />
                    <SelectField name="fee_category_id" label={t("fin.category")} required placeholder={t("common.select")} options={d.categories.filter((c) => c.is_active).map((c) => ({ value: c.id, label: c.name }))} />
                    <TextField name="amount" label={`${t("fin.amount")} (${ctx.settings.currency})`} required inputMode="decimal" hint={t("fin.amountHint")} />
                    <SelectField name="term_id" label={t("acad.term")} placeholder={t("fin.everyTerm")} options={d.terms.map((x) => ({ value: x.id, label: `${x.year_name} – ${x.name}` }))} hint={t("fin.termHint")} />
                  </ActionDialog>
                  {s.item_count > 0 && (
                    <ActionDialog action={generateInvoicesAction} title={t("fin.generate")} description={t("fin.generateHint")} trigger={t("fin.generate")} submitLabel={t("fin.generate")} triggerClassName="btn btn-primary btn-sm">
                      <input type="hidden" name="fee_structure_id" value={s.id} />
                      <SelectField name="term_id" label={t("acad.term")} placeholder={t("fin.everyTerm")} options={d.terms.map((x) => ({ value: x.id, label: `${x.year_name} – ${x.name}` }))} />
                      <TextField name="due_on" type="date" label={t("fin.dueOn")} />
                    </ActionDialog>)}
                </span>)}>
              {d.items.filter((i) => i.fee_structure_id === s.id).length === 0 ? <p className="px-5 py-4 text-[13.5px] text-muted">{t("fin.noItems")}</p> : (
                <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("fin.category")}</th><th>{t("acad.term")}</th><th className="right">{t("fin.amount")}</th></tr></thead>
                  <tbody>{d.items.filter((i) => i.fee_structure_id === s.id).map((i) => (
                    <tr key={i.id}><td data-label={t("fin.category")} className="font-medium">{i.category}</td><td data-label={t("acad.term")}>{i.term_name ?? t("fin.everyTerm")}</td><td data-label={t("fin.amount")} className="right num">{m(i.amount)}</td></tr>))}
                  </tbody></table></div>)}
              <p className="border-t border-line px-5 py-3 text-[12.5px] text-muted">{t("fin.invoicesFromStructure", { n: s.invoice_count })}</p>
            </Section>))}
        </div>)}
    </>
  );
}

