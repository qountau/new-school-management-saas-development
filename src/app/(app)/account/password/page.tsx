import { ActionForm, SubmitButton, TextField } from "@/components/ui/Form";
import { PageHeader, Section } from "@/components/ui/Blocks";
import { getT, requireUser } from "@/lib/context";
import { changePassword } from "@/app/actions/password";

/**
 * Change your own password.
 *
 * Available to every signed-in account (not just school administrators), because
 * "password management" is an account property, not a school permission. The
 * re-authentication and session-revocation rules live in the server action and in
 * lib/auth.ts; this page is only the form.
 */
export default async function ChangePasswordPage() {
  const ctx = await requireUser();
  const t = await getT();
  return (
    <>
      <PageHeader title={t("auth.changePassword")} description={ctx.email} />
      <Section title={t("auth.changePassword")}>
        <ActionForm action={changePassword} className="grid max-w-md gap-4" resetOnSuccess>
          <TextField
            name="current_password"
            type="password"
            label={t("auth.currentPassword")}
            required
            autoComplete="current-password"
          />
          <TextField
            name="new_password"
            type="password"
            label={t("auth.newPassword")}
            hint={t("auth.passwordHint")}
            required
            autoComplete="new-password"
          />
          <TextField
            name="confirm_password"
            type="password"
            label={t("auth.confirmPassword")}
            required
            autoComplete="new-password"
          />
          <SubmitButton>{t("auth.changePassword")}</SubmitButton>
        </ActionForm>
        <p className="mt-4 max-w-md text-sm text-muted">{t("auth.passwordChanged")}</p>
      </Section>
    </>
  );
}
