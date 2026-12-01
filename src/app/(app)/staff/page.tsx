import { Plus, Pencil } from "lucide-react";
import { StatusBadge } from "@/components/ui/Badge";
import { ActionDialog } from "@/components/ui/dialog";
import { SelectField, TextField } from "@/components/ui/Form";
import { EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { staffData } from "@/dal/admin";
import { can, getT, requireSchool } from "@/lib/context";
import { formatPhone } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { createDepartmentAction, createEmployeeAction, editEmployeeAction } from "./actions";

export default async function StaffPage() {
  const ctx = await requireSchool("staff.view");
  const t = await getT();
  const d = await staffData(ctx);
  const manage = can(ctx, "staff.manage");
  const plus = (l: string) => <><Plus className="size-4" aria-hidden />{l}</>;
  
  return (
    <>
      <PageHeader title={t("staff.title")} description={t("staff.subtitle")} actions={manage && (
        <>
          <ActionDialog action={createDepartmentAction} title={t("staff.addDepartment")} trigger={plus(t("staff.addDepartment"))} submitLabel={t("common.save")}><TextField name="name" label={t("common.name")} required /></ActionDialog>
          <ActionDialog action={createEmployeeAction} title={t("staff.addEmployee")} trigger={plus(t("staff.addEmployee"))} submitLabel={t("common.save")} triggerClassName="btn btn-primary btn-sm">
            <div className="grid gap-4 sm:grid-cols-2"><TextField name="employee_number" label={t("staff.number")} required /><TextField name="full_name" label={t("staff.fullName")} required /></div>
            <div className="grid gap-4 sm:grid-cols-2"><TextField name="job_title" label={t("staff.jobTitle")} required />
              <SelectField name="employment_type" label={t("staff.employmentType")} required defaultValue="permanent" options={(["permanent", "contract", "part_time", "volunteer"] as const).map((x) => ({ value: x, label: t(`emp.${x}` as Key) }))} /></div>
            <SelectField name="department_id" label={t("staff.department")} placeholder={t("common.none")} options={d.departments.map((x) => ({ value: x.id, label: x.name }))} />
            <div className="grid gap-4 sm:grid-cols-2"><TextField name="phone" type="tel" label={t("common.phone")} hint={t("common.phoneHint")} /><TextField name="email" type="email" label={t("common.email")} /></div>
            <TextField name="hired_on" type="date" label={t("staff.hiredOn")} />
          </ActionDialog>
        </>)} />
      <div className="grid gap-6 lg:grid-cols-[1fr_280px]">
        <Section>
          {d.employees.length === 0 ? <EmptyState title={t("staff.empty")} description={t("staff.emptyHint")} /> : (
            <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("common.name")}</th><th>{t("staff.number")}</th><th>{t("staff.jobTitle")}</th><th>{t("staff.department")}</th><th>{t("common.phone")}</th><th>{t("common.status")}</th><th className="right">Actions</th></tr></thead>
              <tbody>{d.employees.map((e) => (
                <tr key={e.id}>
                  <td data-label={t("common.name")} className="font-medium">{e.full_name}</td>
                  <td data-label={t("staff.number")} className="num text-[13px]">{e.employee_number}</td>
                  <td data-label={t("staff.jobTitle")}>{e.job_title}</td>
                  <td data-label={t("staff.department")}>{e.department ?? "—"}</td>
                  <td data-label={t("common.phone")} className="num text-[13px]">{formatPhone(e.phone)}</td>
                  <td data-label={t("common.status")}><StatusBadge status={e.status} t={t} /></td>
                  <td className="right">
                    {manage && (
                      <ActionDialog action={editEmployeeAction} title="Edit Employee" trigger={<Pencil className="size-4" />} submitLabel={t("common.save")} triggerClassName="btn btn-ghost btn-sm" >
                        <input type="hidden" name="id" value={e.id} />
                        <div className="grid gap-4 sm:grid-cols-2">
                          <TextField name="employee_number" label={t("staff.number")} defaultValue={e.employee_number} required />
                          <TextField name="full_name" label={t("staff.fullName")} defaultValue={e.full_name} required />
                        </div>
                        <div className="grid gap-4 sm:grid-cols-2">
                          <TextField name="job_title" label={t("staff.jobTitle")} defaultValue={e.job_title} required />
                          {/* 🟢 FIXED: Default value now matches their actual employment type */}
                          <SelectField name="employment_type" label={t("staff.employmentType")} required defaultValue={e.employment_type} options={(["permanent", "contract", "part_time", "volunteer"] as const).map((x) => ({ value: x, label: t(`emp.${x}` as Key) }))} />
                        </div>
                        {/* 🟢 FIXED: Added defaultValue for their current department */}
                        <SelectField name="department_id" label={t("staff.department")} placeholder={t("common.none")} defaultValue={e.department_id ?? ""} options={d.departments.map((x) => ({ value: x.id, label: x.name }))} />
                        <div className="grid gap-4 sm:grid-cols-2">
                          <TextField name="phone" type="tel" label={t("common.phone")} defaultValue={e.phone ?? ""} />
                          <TextField name="email" type="email" label={t("common.email")} defaultValue={e.email ?? ""} />
                        </div>
                        {/* 🟢 FIXED: Added defaultValue for hire date */}
                        <TextField name="hired_on" type="date" label={t("staff.hiredOn")} defaultValue={e.hired_on ?? ""} />
                      </ActionDialog>
                    )}
                  </td>
                </tr>))}
              </tbody></table></div>)}
        </Section>
        <Section title={t("staff.departments")}>
          {d.departments.length === 0 ? <p className="px-5 py-4 text-[13.5px] text-muted">{t("staff.noDepartments")}</p> : (
            <ul className="divide-y divide-line/70">{d.departments.map((x) => <li key={x.id} className="flex justify-between px-5 py-3 text-[13.5px]"><span className="font-medium">{x.name}</span><span className="num text-muted">{x.staff_count}</span></li>)}</ul>)}
        </Section>
      </div>
    </>
  );
}