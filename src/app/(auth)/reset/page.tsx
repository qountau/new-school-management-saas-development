import Link from "next/link";
import { redirect } from "next/navigation";
import { ActionForm, SubmitButton, TextField } from "@/components/ui/Form";
import { getCtx, getT } from "@/lib/context";
import { requestReset } from "./actions";

/** Step 1: ask for a reset link. Step 2 (token) lives at /reset/[token]. */
export default async function ResetRequestPage() {
  if (await getCtx()) redirect("/dashboard");
  const t = await getT();
  return (
    <>
      <h1 className="text-[28px]">{t("auth.resetTitle")}</h1>
      <p className="mt-1.5 text-muted">{t("auth.resetIntro")}</p>
      <ActionForm action={requestReset} className="mt-8 grid gap-4">
        <TextField name="email" type="email" label={t("auth.email")} required autoComplete="email" inputMode="email" />
        <SubmitButton className="mt-2 h-10 w-full">{t("auth.resetSend")}</SubmitButton>
      </ActionForm>
      <p className="mt-6 text-center text-[13.5px] text-muted">
        <Link href="/login" className="font-semibold text-brand hover:underline">{t("auth.backToSignIn")}</Link>
      </p>
    </>
  );
}

