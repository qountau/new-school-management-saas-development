import Link from "next/link";
import { redirect } from "next/navigation";
import { ActionForm, CheckField, SubmitButton, TextField } from "@/components/ui/Form";
import { getCtx, getT } from "@/lib/context";
import { register } from "../actions";

export default async function RegisterPage() {
  if (await getCtx()) redirect("/dashboard");
  const t = await getT();
  return (
    <>
      <h1 className="text-[28px]">{t("auth.createAccountTitle")}</h1>
      <p className="mt-1.5 text-muted">{t("auth.registerIntro")}</p>
      <ActionForm action={register} className="mt-8 grid gap-4">
        <TextField name="full_name" label={t("auth.fullName")} required autoComplete="name" />
        <TextField name="email" type="email" label={t("auth.email")} required autoComplete="email" inputMode="email" />
        <TextField name="password" type="password" label={t("auth.password")} required autoComplete="new-password" hint={t("auth.passwordHint")} />
        <CheckField
          name="accept"
          label={t("auth.accept")}
          hint={
            <>
              <Link href="/terms" className="text-brand underline" prefetch={false}>{t("legal.termsTitle")}</Link>
              <span className="mx-1" aria-hidden>·</span>
              <Link href="/privacy" className="text-brand underline" prefetch={false}>{t("legal.privacyTitle")}</Link>
            </>
          }
        />
        <SubmitButton className="mt-2 h-10 w-full">{t("auth.createAccount")}</SubmitButton>
      </ActionForm>
      <p className="mt-6 text-center text-[13.5px] text-muted">
        {t("auth.haveAccount")} <Link href="/login" className="font-semibold text-brand hover:underline">{t("auth.signIn")}</Link>
      </p>
    </>
  );
}

