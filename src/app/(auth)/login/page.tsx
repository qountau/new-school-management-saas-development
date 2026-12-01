import Link from "next/link";
import { redirect } from "next/navigation";
import { ActionForm, SubmitButton, TextField } from "@/components/ui/Form";
import { getCtx, getT } from "@/lib/context";
import { login } from "../actions";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ reset?: string }> }) {
  if (await getCtx()) redirect("/dashboard");
  const t = await getT();
  const sp = await searchParams;
  return (
    <>
      <h1 className="text-[28px]">{t("auth.welcomeBack")}</h1>
      <p className="mt-1.5 text-muted">{t("auth.signInIntro")}</p>
      {sp.reset === "1" && (
        <p role="status" className="mt-4 rounded-[10px] border border-success/40 bg-success-soft px-4 py-3 text-[13.5px] text-success">{t("auth.resetDone")}</p>
      )}
      <ActionForm action={login} className="mt-8 grid gap-4">
        <TextField name="email" type="email" label={t("auth.email")} required autoComplete="email" inputMode="email" />
        <TextField name="password" type="password" label={t("auth.password")} required autoComplete="current-password" />
        <SubmitButton className="mt-2 h-10 w-full">{t("auth.signIn")}</SubmitButton>
      </ActionForm>
      <div className="mt-4 text-center text-[13.5px]">
        <Link href="/reset" className="text-muted hover:text-ink hover:underline">{t("auth.forgotPassword")}</Link>
      </div>
      <p className="mt-6 text-center text-[13.5px] text-muted">
        {t("auth.noAccount")} <Link href="/register" className="font-semibold text-brand hover:underline">{t("auth.createAccount")}</Link>
      </p>
    </>
  );
}

