import Link from "next/link";
import { ActionForm, SubmitButton, TextField } from "@/components/ui/Form";
import { getT } from "@/lib/context";
import { confirmPasswordReset } from "../actions";

/** Password form reached after Supabase exchanged a recovery PKCE code. */
export default async function RecoveryPasswordPage() {
  const t = await getT();
  return (
    <>
      <h1 className="text-[28px]">{t("auth.resetNewTitle")}</h1>
      <p className="mt-1.5 text-muted">{t("auth.resetNewIntro")}</p>
      <ActionForm action={confirmPasswordReset} className="mt-8 grid gap-4">
        <input type="hidden" name="token" value="session-recovery" />
        <TextField name="password" type="password" label={t("auth.newPassword")} required autoComplete="new-password" hint={t("auth.passwordHint")} />
        <SubmitButton className="mt-2 h-10 w-full">{t("auth.resetConfirm")}</SubmitButton>
      </ActionForm>
      <p className="mt-6 text-center text-[13.5px] text-muted">
        <Link href="/login" className="font-semibold text-brand hover:underline">{t("auth.backToSignIn")}</Link>
      </p>
    </>
  );
}
