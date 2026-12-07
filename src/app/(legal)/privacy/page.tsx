import type { Metadata } from "next";
import Link from "next/link";
import { getT } from "@/lib/context";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: "Privacy notice" };

/**
 * The privacy notice consent refers to (Section 6, cycle 12 — S6-18).
 *
 * Measured before: /privacy returned 404 while the register form required consent to it. This page
 * describes what the system actually does — it is written from the code and the database, not from
 * a template, so every sentence here is checkable against the repository:
 *
 *   * guardians are linked by invitation and the account holder must claim it
 *     (`create_guardian_invitation` / `claim_guardian_invitation`);
 *   * a teacher sees only the pupils of the classes they are assigned to
 *     (`visible_student_scope()`, migration 20261203000137);
 *   * the audit log records which fields changed, never the values
 *     (`audit.privacyNote`);
 *   * national numbers and dates are normalised and stored per school.
 *
 * The sections that depend on the operator's contracts (retention periods, the data-protection
 * contact, cross-border transfer terms) are marked as placeholders rather than invented.
 */
export default async function PrivacyPage() {
  const t = await getT();
  return (
    <div className="mx-auto max-w-2xl px-5 py-10 sm:px-8">
      <h1 className="text-[26px] leading-tight sm:text-[28px]">{t("legal.privacyTitle")}</h1>
      <p className="mt-2 text-[13.5px] text-muted">{t("legal.updated", { date: "2026-12-03" })}</p>

      <div className="mt-6 space-y-5 text-[14px] leading-relaxed">
        <section>
          <h2 className="text-[16px] font-semibold">{t("legal.privacyWhatTitle")}</h2>
          <p className="mt-1 text-ink/85">{t("legal.privacyWhat", { brand: BRAND.name })}</p>
        </section>
        <section>
          <h2 className="text-[16px] font-semibold">{t("legal.privacyWhoTitle")}</h2>
          <p className="mt-1 text-ink/85">{t("legal.privacyWho")}</p>
        </section>
        <section>
          <h2 className="text-[16px] font-semibold">{t("legal.privacySeesTitle")}</h2>
          <p className="mt-1 text-ink/85">{t("legal.privacySees")}</p>
        </section>
        <section>
          <h2 className="text-[16px] font-semibold">{t("legal.privacyStoreTitle")}</h2>
          <p className="mt-1 text-ink/85">{t("legal.privacyStore")}</p>
        </section>
        <section>
          <h2 className="text-[16px] font-semibold">{t("legal.privacyRightsTitle")}</h2>
          <p className="mt-1 text-ink/85">{t("legal.privacyRights")}</p>
        </section>
        <section>
          <h2 className="text-[16px] font-semibold">{t("legal.privacyPlaceholderTitle")}</h2>
          <p className="mt-1 rounded-lg border border-line bg-canvas p-3 text-[13px] text-muted">
            {t("legal.privacyPlaceholder")}
          </p>
        </section>
      </div>

      <p className="mt-8 text-[13.5px]">
        <Link href="/terms" className="text-brand underline">{t("legal.termsTitle")}</Link>
        <span className="mx-2 text-muted">·</span>
        <Link href="/login" className="text-brand underline">{t("auth.signIn")}</Link>
      </p>
    </div>
  );
}
