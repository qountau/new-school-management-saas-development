import Link from "next/link";
import { getI18n } from "@/lib/i18n/server";

export default async function NotFound() {
  const { t } = await getI18n();
  return (
    <div className="grid min-h-[70dvh] place-items-center px-6">
      <div className="max-w-sm text-center">
        <p className="num text-[44px] font-semibold text-brand">404</p>
        <h1 className="mt-1 text-lg font-semibold">{t("Page not found")}</h1>
        <p className="mt-1 text-[14px] text-muted">{t("The page does not exist, or you do not have access to it.")}</p>
        <Link href="/dashboard" className="btn btn-primary mt-5">
          {t("Back to dashboard")}
        </Link>
      </div>
    </div>
  );
}

