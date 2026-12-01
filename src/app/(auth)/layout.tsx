import type { ReactNode } from "react";
import { Check } from "lucide-react";
import { Wordmark } from "@/components/shell/logo";
import { getLang, getT } from "@/lib/context";
import { LANG_LABEL, LANGS } from "@/lib/i18n";
import { setLanguage } from "@/app/actions/session";

export default async function AuthLayout({ children }: { children: ReactNode }) {
  const t = await getT();
  const lang = await getLang();
  const points = ["auth.point1", "auth.point2", "auth.point3"] as const;
  return (
    <div className="grid min-h-dvh lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
      <aside className="relative hidden flex-col justify-between bg-brand p-12 text-white lg:flex">
        <div className="flex items-center gap-2.5 text-white [&_span]:text-white"><Wordmark /></div>
        <div className="max-w-md">
          <h2 className="text-[32px] leading-[1.15] tracking-[-0.02em]">{t("auth.tagline")}</h2>
          <ul className="mt-8 space-y-4">
            {points.map((k) => (
              <li key={k} className="flex gap-3 text-[15px] text-white/85">
                <Check className="mt-0.5 size-[18px] shrink-0 text-[#e4c48d]" aria-hidden />
                {t(k)}
              </li>
            ))}
          </ul>
        </div>
        <p className="text-[12.5px] text-white/60">{t("auth.footnote")}</p>
      </aside>
      <div className="flex min-h-dvh flex-col px-5 py-6 sm:px-10">
        <div className="flex items-center justify-between">
          <div className="lg:hidden"><Wordmark /></div>
          <div className="ml-auto flex gap-1" role="group" aria-label={t("shell.language")}>
            {LANGS.map((l) => (
              <form key={l} action={setLanguage}>
                <input type="hidden" name="lang" value={l} />
                <button type="submit" aria-pressed={l === lang} className={`btn btn-sm ${l === lang ? "bg-sage text-brand" : "btn-ghost"}`}>{LANG_LABEL[l]}</button>
              </form>
            ))}
          </div>
        </div>
        <div className="page-enter m-auto w-full max-w-[420px] py-10">{children}</div>
      </div>
    </div>
  );
}

