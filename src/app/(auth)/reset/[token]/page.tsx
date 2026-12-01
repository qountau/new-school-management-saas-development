import Link from "next/link";
import { redirect } from "next/navigation";
import { ActionForm, SubmitButton, TextField } from "@/components/ui/Form";
import { getCtx, getT } from "@/lib/context";
import { confirmPasswordReset } from "../actions";

/** Step 2: choose a new password with the token from the reset link. */
export default async function ResetConfirmPage({ params }: { params: Promise<{ token: string }> }) {
  if (await getCtx()) redirect("/dashboard");
  const t = await getT();
  const { token } = await params;
  if (!token || token.length < 10) redirect("/reset");
  return (
    <>
      <h1 className="text-[28px]">{t("auth.resetNewTitle")}</h1>
      <p className="mt-1.5 text-muted">{t("auth.resetNewIntro")}</p>
      <ActionForm action={confirmPasswordReset} className="mt-8 grid gap-4">
        <input type="hidden" name="token" value={token} />
        <TextField name="password" type="password" label={t("auth.newPassword")} required autoComplete="new-password" hint={t("auth.passwordHint")} />
        <SubmitButton className="mt-2 h-10 w-full">{t("auth.resetConfirm")}</SubmitButton>
      </ActionForm>
      <p className="mt-6 text-center text-[13.5px] text-muted">
        <Link href="/login" className="font-semibold text-brand hover:underline">{t("auth.backToSignIn")}</Link>
      </p>
    </>
  );
}
