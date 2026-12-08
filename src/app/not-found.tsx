import Link from "next/link";
import { getI18n } from "@/lib/i18n/server";

export default async function NotFound() {
  const { t } = await getI18n();
  return (
    <div className="grid min-h-[70dvh] place-items-center px-6">
      <div className="max-w-sm text-center">
        <p className="num text-[44px] font-semibold text-brand">404</p>
        <h1 className="mt-1 text-lg font-semibold">{t("nf.title")}</h1>
        <p className="mt-1 text-[14px] text-muted">{t("nf.body")}</p>
        <Link href="/dashboard" className="btn btn-primary mt-5">
          {t("nf.back")}
        </Link>
      </div>
    </div>
  );
}

