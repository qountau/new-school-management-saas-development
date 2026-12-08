import Link from "next/link";
import { Plus } from "lucide-react";
import { StatusBadge } from "@/components/ui/Badge";
import { ActionDialog } from "@/components/ui/dialog";
import { ActionForm, CheckField, FormSection, SelectField, SubmitButton, TextField } from "@/components/ui/Form";
import { EmptyState, PageHeader, Section, Tabs } from "@/components/ui/Blocks";
import { schoolSettingsData } from "@/dal/admin";
import { can, getT, requireSchool } from "@/lib/context";
import { LANG_LABEL, LANGS } from "@/lib/i18n";
import { createCampusAction, rotateInviteCodeAction, updateSchoolAction, updateSettingsAction } from "./actions";
import { one, withUser } from "@/lib/db";

const TABS = ["profile", "regional", "campuses"] as const;

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const ctx = await requireSchool("settings.manage");
  const t = await getT();
  const sp = await searchParams;
  const tab = (TABS as readonly string[]).includes(sp.tab ?? "") ? (sp.tab as (typeof TABS)[number]) : "profile";
  const { school, settings, campuses } = await schoolSettingsData(ctx);
  
  // The invite code is a staff-join capability, so it is not part of the plain
  // `schools` SELECT grant (migration 20261203000043). It is served only to
  // callers holding settings.manage, which this page already requires.
  const inviteCode = await withUser(ctx.userId, async (db) => {
    const res = await one<{ code: string }>(db, "select public.my_school_invite_code($1) as code", [ctx.schoolId]);
    return res?.code;
  });

  const tabs = TABS.map((x) => ({ id: x, href: `/settings?tab=${x}`, label: t(`set.tab.${x}` as never) }));

  return (
    <>
      <PageHeader title={t("set.title")} description={t("set.subtitle")} />
      
      {/* 🟢 NEW: School Invite Code Widget */}
      <div className="panel mb-6 flex flex-col items-start justify-between gap-4 p-5 sm:flex-row sm:items-center">
        <div>
          <h2 className="text-lg font-semibold text-ink">School Invite Code</h2>
          <p className="text-sm text-muted">Share this code only with staff who should request access. Parents use student-specific guardian invitations.</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="rounded-md border border-brand/20 bg-sage px-6 py-3 font-mono text-2xl font-bold tracking-widest text-brand">
            {inviteCode || "Not generated"}
          </div>
          <ActionDialog
            action={rotateInviteCodeAction}
            title="Rotate the invite code?"
            description="The current code stops working immediately. Staff who have not yet requested access will need the new one."
            trigger="Rotate"
            submitLabel="Rotate code"
          />
        </div>
      </div>

      <Tabs items={tabs} current={tab} />

      {can(ctx, "academics.manage_grading") && (
        <div className="panel mb-6 flex flex-col items-start justify-between gap-3 p-5 sm:flex-row sm:items-center">
          <div>
            <h2 className="text-lg font-semibold text-ink">{t("nav.gradingScale")}</h2>
            <p className="text-sm text-muted">{t("gs.hubHint")}</p>
          </div>
          <Link href="/settings/academics/grading" className="btn btn-ghost btn-sm">{t("common.open")}</Link>
        </div>
      )}
      
      {tab === "profile" && school && (
        <ActionForm action={updateSchoolAction} className="panel p-6 sm:p-8">
          <FormSection title={t("onb.identity")}>
            <div className="sm:col-span-2"><TextField name="name" label={t("onb.schoolName")} required defaultValue={school.name} /></div>
            <TextField name="registration_number" label={t("onb.regNumber")} defaultValue={school.registration_number ?? ""} />
            <div><p className="label">{t("onb.schoolType")}</p><p className="input bg-canvas text-muted">{t(`onb.type.${school.school_type}` as never)}</p></div>
            <div className="sm:col-span-2"><p className="label">{t("onb.slug")}</p><p className="input num bg-canvas text-muted">{school.slug}</p></div>
          </FormSection>
          <FormSection title={t("onb.location")}>
            <TextField name="region" label={t("onb.region")} defaultValue={school.region ?? ""} /><TextField name="district" label={t("onb.district")} defaultValue={school.district ?? ""} />
            <div className="sm:col-span-2"><TextField name="address" label={t("onb.address")} defaultValue={school.address ?? ""} /></div>
          </FormSection>
          <FormSection title={t("onb.contact")}>
            <TextField name="email" type="email" label={t("onb.email")} defaultValue={school.email ?? ""} /><TextField name="phone" type="tel" label={t("onb.phone")} hint={t("common.phoneHint")} defaultValue={school.phone ?? ""} />
          </FormSection>
          <div className="flex justify-end border-t border-line pt-5"><SubmitButton>{t("common.save")}</SubmitButton></div>
        </ActionForm>
      )}
      {tab === "regional" && settings && (
        <ActionForm action={updateSettingsAction} className="panel p-6 sm:p-8">
          <FormSection title={t("set.language")} description={t("set.languageHint")}>
            <SelectField name="default_language" label={t("set.defaultLanguage")} required defaultValue={settings.default_language} options={LANGS.map((l) => ({ value: l, label: LANG_LABEL[l] }))} />
            <SelectField name="date_format" label={t("set.dateFormat")} required defaultValue={settings.date_format} options={["dd/MM/yyyy", "MM/dd/yyyy", "yyyy-MM-dd", "d MMM yyyy"].map((f) => ({ value: f, label: f }))} />
            <div><p className="label">{t("set.currency")}</p><p className="input bg-canvas text-muted">{settings.currency.trim()}</p><p className="hint">{t("set.currencyHint")}</p></div>
            <div><p className="label">{t("set.timezone")}</p><p className="input bg-canvas text-muted">{settings.timezone}</p></div>
          </FormSection>
          <FormSection title={t("set.numbering")} description={t("set.numberingHint")}>
            <TextField name="admission_number_prefix" label={t("set.admissionPrefix")} required defaultValue={settings.admission_number_prefix} maxLength={8} hint={t("set.prefixHint")} />
          </FormSection>
          <FormSection title={t("set.portal")} description={t("set.portalHint")}>
            <div className="sm:col-span-2"><CheckField name="student_portal_enabled" label={t("set.studentPortal")} defaultChecked={settings.student_portal_enabled} /></div>
          </FormSection>
          <div className="flex justify-end border-t border-line pt-5"><SubmitButton>{t("common.save")}</SubmitButton></div>
        </ActionForm>
      )}
      {tab === "campuses" && (
        <Section title={t("set.tab.campuses")} actions={
          <ActionDialog action={createCampusAction} title={t("set.addCampus")} trigger={<><Plus className="size-4" aria-hidden />{t("set.addCampus")}</>} submitLabel={t("common.save")} triggerClassName="btn btn-primary btn-sm">
            <TextField name="name" label={t("common.name")} required /><TextField name="code" label={t("acad.code")} maxLength={20} /><TextField name="address" label={t("onb.address")} />
          </ActionDialog>}>
          {campuses.length === 0 ? <EmptyState title={t("common.noResults")} /> : (
            <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("common.name")}</th><th>{t("acad.code")}</th><th>{t("onb.address")}</th><th>{t("common.status")}</th></tr></thead>
              <tbody>{campuses.map((c) => (
                <tr key={c.id}><td data-label={t("common.name")} className="font-medium">{c.name} {c.is_main && <span className="badge badge-info ml-1">{t("set.main")}</span>}</td><td data-label={t("acad.code")} className="num text-[13px]">{c.code ?? "—"}</td><td data-label={t("onb.address")}>{c.address ?? "—"}</td><td data-label={t("common.status")}><StatusBadge status={c.status} t={t} /></td></tr>))}
              </tbody></table></div>)}
        </Section>
      )}
    </>
  );
}