import { Plus, AlertTriangle, Trash2 } from "lucide-react";
import { StatusBadge } from "@/components/ui/Badge";
import { ActionDialog } from "@/components/ui/dialog";
import { ActionForm, SelectField, SubmitButton, TextAreaField, TextField } from "@/components/ui/Form";
import { Avatar, EmptyState, PageHeader, Section, Tabs } from "@/components/ui/Blocks";
import { membersData } from "@/dal/admin";
import { can, getT, requireSchool } from "@/lib/context";
import { inviteMemberAction, createRoleAction, setMemberStatusAction, changeMemberRoleAction, removeMemberAction } from "../actions";

export default async function MembersPage({ searchParams }: { searchParams: Promise<{ type?: string }> }) {
  const ctx = await requireSchool(["members.manage", "roles.manage"]);
  const t = await getT();
  
  const sp = await searchParams;
  const filterType = sp.type || "all";

  const d = await membersData(ctx);
  const mine = new Set(d.myPerms);
  const byModule = d.permissions.reduce<Record<string, typeof d.permissions>>((acc, p) => { (acc[p.module] ??= []).push(p); return acc; }, {});
  const plus = (l: string) => <><Plus className="size-4" aria-hidden />{l}</>;
  const roleLabel = (key: string, name: string) => (["school_owner", "headmaster", "school_admin", "academic_officer", "teacher", "accountant", "receptionist", "parent", "student"].includes(key) ? t(`role.${key}` as never) : name);

  const filteredMembers = d.members.filter((m) => {
    if (filterType === "all") return true;
    const isParent = m.role_keys.includes("parent") || m.role_keys.includes("student");
    const isStaff = m.role_keys.some((k) => ["teacher", "headmaster", "accountant", "receptionist", "academic_officer", "school_admin"].includes(k));
    if (filterType === "parents") return isParent;
    if (filterType === "staff") return isStaff;
    return true;
  });

  return (
    <>
      <PageHeader title={t("mem.title")} description={t("mem.subtitle")} />
      
      <div className="mb-6">
        <Tabs 
          items={[
            { id: "all", href: "/settings/members", label: "All Members" },
            { id: "staff", href: "/settings/members?type=staff", label: "Staff" },
            { id: "parents", href: "/settings/members?type=parents", label: "Parents & Students" },
          ]} 
          current={filterType} 
        />
      </div>

      <div className="space-y-6">
        {can(ctx, "members.manage") && (
          <Section title={t("mem.members")} actions={
            <ActionDialog action={inviteMemberAction} title={t("mem.add")} description={t("mem.addHint")} trigger={plus(t("mem.add"))} submitLabel={t("mem.add")} triggerClassName="btn btn-primary btn-sm">
              
              <TextField name="email" type="email" label={t("auth.email")} required />
              <SelectField name="role_id" label={t("common.role")} required placeholder={t("common.select")} options={d.roles.map((r) => ({ value: r.id, label: roleLabel(r.key, r.name) }))} hint={t("mem.roleHint")} />
              
              <div className="my-4 flex gap-3 rounded-md bg-amber-50 p-3 text-sm text-amber-900 border border-amber-200">
                <AlertTriangle className="size-5 shrink-0 text-amber-600" />
                <div>
                  <p className="font-semibold">Role Assignment Reminder</p>
                  <p className="mt-1 leading-tight">
                    Ensure you select the correct role. Parents and Guardians should <strong>only</strong> be assigned the &quot;Parent&quot; role. Staff members must be assigned a Staff role (Teacher, Accountant, etc.).
                  </p>
                </div>
              </div>

            </ActionDialog>}>
            {filteredMembers.length === 0 ? <EmptyState title={t("common.noResults")} /> : (
              <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("common.name")}</th><th>{t("mem.roles")}</th><th>{t("common.status")}</th><th className="right"><span className="sr-only">{t("common.actions")}</span></th></tr></thead>
                <tbody>{filteredMembers.map((m) => (
                  <tr key={m.id}>
                    <td data-label={t("common.name")}><span className="flex items-center gap-3 font-medium"><Avatar name={m.full_name ?? "?"} size={30} />{m.full_name || "—"} {m.is_me && <span className="badge badge-neutral">{t("mem.you")}</span>}</span></td>
                    <td data-label={t("mem.roles")}><span className="flex flex-wrap justify-end gap-1.5 sm:justify-start">{m.role_keys.map((k, i) => <span key={k} className="badge badge-info">{roleLabel(k, m.roles[i] ?? k)}</span>)}</span></td>
                    <td data-label={t("common.status")}><StatusBadge status={m.status} t={t} /></td>
                    <td data-label="" className="right">
                      {!m.is_me && (
                        <div className="flex flex-wrap items-center justify-end gap-2">
                          
                          {/* Change Role Dropdown */}
                          <ActionForm action={changeMemberRoleAction} className="flex items-center gap-1.5">
                            <input type="hidden" name="membership_id" value={m.id} />
                            <select name="role_id" aria-label={t("mem.changeRole")} className="input h-8 py-1 text-xs w-52" defaultValue="">
                              <option value="" disabled>{t("mem.changeRole")}</option>
                              {d.roles.map((r) => (
                                <option key={r.id} value={r.id}>{roleLabel(r.key, r.name)}</option>
                              ))}
                            </select>
                            <SubmitButton variant="secondary" className="h-8 py-1 px-2 text-xs">{t("mem.update")}</SubmitButton>
                          </ActionForm>

                          {/* Suspend Button */}
                          <ActionForm action={setMemberStatusAction} className="inline-flex">
                            <input type="hidden" name="membership_id" value={m.id} />
                            <input type="hidden" name="status" value={m.status === "active" ? "suspended" : "active"} />
                            <SubmitButton variant="secondary" className="h-8 py-1 px-2 text-xs">
                              {m.status === "active" ? t("mem.suspend") : t("mem.reactivate")}
                            </SubmitButton>
                          </ActionForm>

                          {/* Remove from school: membership ends, history stays */}
                          <ActionDialog 
                            action={removeMemberAction} 
                            title="Remove from school" 
                            description="Access ends immediately. Payments, invoices and attendance history are kept; the user account itself is not deleted. You cannot remove yourself, another owner (unless you are one), or the last owner."
                            trigger={<Trash2 className="size-4 text-danger" />} 
                            submitLabel="Remove member" 
                            triggerClassName="btn btn-ghost btn-sm text-danger hover:bg-red-50"
                          >
                            <input type="hidden" name="membership_id" value={m.id} />
                          </ActionDialog>

                        </div>
                      )}
                    </td>
                  </tr>))}
                </tbody></table></div>)}
          </Section>)}
        <Section title={t("mem.rolesTitle")} description={t("mem.rolesHint")} actions={can(ctx, "roles.manage") && (
          <ActionDialog action={createRoleAction} title={t("mem.createRole")} description={t("mem.createRoleHint")} trigger={plus(t("mem.createRole"))} submitLabel={t("common.save")}>
            <TextField name="name" label={t("common.name")} required maxLength={80} /><TextAreaField name="description" label={t("common.description")} maxLength={300} />
            <fieldset className="max-h-64 overflow-y-auto rounded-[10px] border border-line p-3">
              <legend className="px-1 text-[13px] font-medium">{t("mem.permissions")}</legend>
              {Object.entries(byModule).map(([mod, perms]) => (
                <div key={mod} className="mb-3 last:mb-0"><p className="mb-1 text-[11.5px] font-medium uppercase tracking-[0.06em] text-muted">{mod}</p>
                  {perms.map((p) => (
                    <label key={p.id} className={`flex items-center gap-2.5 py-1 text-[13.5px] ${mine.has(p.key) ? "" : "opacity-45"}`}>
                      <input type="checkbox" name="permissions" value={p.id} disabled={!mine.has(p.key)} className="size-4 accent-[var(--color-brand)]" /><span className="num text-[12.5px]">{p.key}</span>
                    </label>))}
                </div>))}
            </fieldset>
            <p className="hint">{t("mem.permissionsHint")}</p>
          </ActionDialog>)}>
          <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("common.role")}</th><th className="right">{t("mem.permissions")}</th><th className="right">{t("mem.members")}</th><th>{t("common.type")}</th></tr></thead>
            <tbody>{d.roles.map((r) => (
              <tr key={r.id}><td data-label={t("common.role")} className="font-medium">{roleLabel(r.key, r.name)}</td><td data-label={t("mem.permissions")} className="right num">{r.perm_count}</td><td data-label={t("mem.members")} className="right num">{r.member_count}</td>
                <td data-label={t("common.type")}>{r.is_system ? <span className="badge badge-neutral">{t("mem.system")}</span> : <span className="badge badge-info">{t("mem.custom")}</span>}</td></tr>))}
            </tbody></table></div>
        </Section>
      </div>
    </>
  );
}