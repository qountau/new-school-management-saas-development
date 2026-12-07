import type { Metadata } from "next";
import Link from "next/link";
import { getT } from "@/lib/context";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: "Terms of use" };

/**
 * The document consent is collected against (Section 6, cycle 12 — S6-18).
 *
 * MEASURED BEFORE: the register form required "I agree to the terms of use and privacy notice"
 * (`accept: z.literal("on")` in src/app/(auth)/actions.ts, so the server enforced it), and
 * /terms, /privacy and /legal all returned 404. The consent checkbox was not even a link. A
 * product that holds children's records was collecting consent for a document nobody could read.
 *
 * This is the terms page. It states what the operator of this deployment must settle before the
 * text can be called final — deliberately, because inventing binding legal wording here would be
 * worse than saying plainly that the wording is a placeholder.
 */
export default async function TermsPage() {
  const t = await getT();
  return (
    <div className="mx-auto max-w-2xl px-5 py-10 sm:px-8">
      <h1 className="text-[26px] leading-tight sm:text-[28px]">{t("legal.termsTitle")}</h1>
      <p className="mt-2 text-[13.5px] text-muted">{t("legal.updated", { date: "2026-12-03" })}</p>

      <div className="mt-6 space-y-5 text-[14px] leading-relaxed">
        <section>
          <h2 className="text-[16px] font-semibold">{t("legal.termsWhoTitle")}</h2>
          <p className="mt-1 text-ink/85">{t("legal.termsWho", { brand: BRAND.name })}</p>
        </section>
        <section>
          <h2 className="text-[16px] font-semibold">{t("legal.termsUseTitle")}</h2>
          <p className="mt-1 text-ink/85">{t("legal.termsUse")}</p>
        </section>
        <section>
          <h2 className="text-[16px] font-semibold">{t("legal.termsAccountTitle")}</h2>
          <p className="mt-1 text-ink/85">{t("legal.termsAccount")}</p>
        </section>
        <section>
          <h2 className="text-[16px] font-semibold">{t("legal.termsDataTitle")}</h2>
          <p className="mt-1 text-ink/85">{t("legal.termsData")}</p>
        </section>
        <section>
          <h2 className="text-[16px] font-semibold">{t("legal.termsPlaceholderTitle")}</h2>
          <p className="mt-1 rounded-lg border border-line bg-canvas p-3 text-[13px] text-muted">
            {t("legal.termsPlaceholder")}
          </p>
        </section>
      </div>

      <p className="mt-8 text-[13.5px]">
        <Link href="/privacy" className="text-brand underline">{t("legal.privacyTitle")}</Link>
        <span className="mx-2 text-muted">·</span>
        <Link href="/login" className="text-brand underline">{t("auth.signIn")}</Link>
      </p>
    </div>
  );
}
