import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ActionForm, SubmitButton, TextField } from "@/components/ui/Form";
import { getCtx, getT } from "@/lib/context";
import { requestReset } from "./actions";

/** Step 1: ask for a reset link. Step 2 (token) lives at /reset/[token]. */
export default async function ResetRequestPage() {
  if (await getCtx()) redirect("/dashboard");
  const t = await getT();
  const preview = (await cookies()).get("reset_preview")?.value;
  return (
    <>
      <h1 className="text-[28px]">{t("auth.resetTitle")}</h1>
      <p className="mt-1.5 text-muted">{t("auth.resetIntro")}</p>
      <ActionForm action={requestReset} className="mt-8 grid gap-4">
        <TextField name="email" type="email" label={t("auth.email")} required autoComplete="email" inputMode="email" />
        <SubmitButton className="mt-2 h-10 w-full">{t("auth.resetSend")}</SubmitButton>
      </ActionForm>
      {preview && (
        <div className="panel mt-6 p-4">
          <p className="text-[12.5px] font-medium">{t("auth.resetPreviewTitle")}</p>
          <p className="mt-1 text-[12.5px] text-muted">{t("auth.resetPreviewHint")}</p>
          <Link href={`/reset/${preview}`} className="btn btn-secondary btn-sm mt-3 w-full">{t("auth.resetOpenLink")}</Link>
        </div>
      )}
      <p className="mt-6 text-center text-[13.5px] text-muted">
        <Link href="/login" className="font-semibold text-brand hover:underline">{t("auth.backToSignIn")}</Link>
      </p>
    </>
  );
}

