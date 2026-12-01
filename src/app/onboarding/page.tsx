import Link from "next/link";
import { Wordmark } from "@/components/shell/logo";
import { ActionForm, FormSection, SelectField, SubmitButton, TextField } from "@/components/ui/Form";
import { requireUser, getT } from "@/lib/context";
import { logout } from "@/app/actions/session";
import { one, withUser } from "@/lib/db";
import { registerSchool } from "./actions";

export default async function OnboardingPage() {
  const ctx = await requireUser();
  const t = await getT();
  // Schools are created by the platform owner. Self-service stays closed unless explicitly switched on.
  const open = ctx.isPlatformAdmin || (await withUser(ctx.userId, (db) => one<{ value: string }>(db, "select value from public.system_settings where key = 'self_service_school_registration'")))?.value === "on";
  if (!open) {
    return (
      <div className="min-h-dvh">
        <header className="flex h-16 items-center justify-between border-b border-line bg-surface px-5 sm:px-8">
          <Wordmark />
          <form action={logout}><button className="btn btn-ghost btn-sm" type="submit">{t("auth.signOut")}</button></form>
        </header>
        <main className="mx-auto max-w-xl px-5 py-16 text-center">
          <h1 className="text-[24px]">{t("onb.inviteOnlyTitle")}</h1>
          <p className="mt-3 text-muted">{t("onb.inviteOnlyBody")}</p>
          <Link href="/join" className="btn btn-primary mt-6">{t("onb.joinWithCode")}</Link>
        </main>
      </div>
    );
  }
  return (
    <div className="min-h-dvh">
      <header className="flex h-16 items-center justify-between border-b border-line bg-surface px-5 sm:px-8">
        <Wordmark />
        <div className="flex items-center gap-3 text-[13px] text-muted">
          <span className="hidden sm:inline">{ctx.email}</span>
          {ctx.schools.length > 0 && <Link href="/dashboard" className="btn btn-secondary btn-sm">{t("common.cancel")}</Link>}
          <form action={logout}><button className="btn btn-ghost btn-sm" type="submit">{t("auth.signOut")}</button></form>
        </div>
      </header>
      <main className="page-enter mx-auto max-w-3xl px-5 py-10 sm:px-8">
        <h1 className="text-[28px]">{t("onb.title")}</h1>
        <p className="mt-1.5 max-w-xl text-muted">{t("onb.intro")}</p>
        <ActionForm action={registerSchool} className="panel mt-8 p-6 sm:p-8">
          <FormSection title={t("onb.identity")} description={t("onb.identityHint")}>
            <div className="sm:col-span-2"><TextField name="name" label={t("onb.schoolName")} required maxLength={200} /></div>
            <SelectField name="school_type" label={t("onb.schoolType")} required placeholder={t("common.select")} options={[
              { value: "primary", label: t("onb.type.primary") }, { value: "secondary", label: t("onb.type.secondary") }, { value: "combined", label: t("onb.type.combined") },
            ]} />
            <TextField name="registration_number" label={t("onb.regNumber")} hint={t("onb.regHint")} maxLength={60} />
            <div className="sm:col-span-2"><TextField name="slug" label={t("onb.slug")} hint={t("onb.slugHint")} maxLength={60} /></div>
          </FormSection>
          <FormSection title={t("onb.location")}>
            <TextField name="region" label={t("onb.region")} maxLength={100} />
            <TextField name="district" label={t("onb.district")} maxLength={100} />
            <div className="sm:col-span-2"><TextField name="address" label={t("onb.address")} maxLength={300} /></div>
          </FormSection>
          <FormSection title={t("onb.contact")}>
            <TextField name="email" type="email" label={t("onb.email")} inputMode="email" />
            <TextField name="phone" type="tel" label={t("onb.phone")} hint={t("common.phoneHint")} inputMode="tel" />
          </FormSection>
          <div className="mt-2 flex justify-end border-t border-line pt-5"><SubmitButton className="h-10 px-5">{t("onb.submit")}</SubmitButton></div>
        </ActionForm>
      </main>
    </div>
  );
}

