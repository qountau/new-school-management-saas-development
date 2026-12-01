import Link from "next/link";
import { ShieldAlert } from "lucide-react";
import { getT } from "@/lib/context";

export default async function ForbiddenPage() {
  const t = await getT();
  return (
    <main className="grid min-h-dvh place-items-center px-6">
      <div className="page-enter max-w-md text-center">
        <span className="mx-auto mb-4 grid size-12 place-items-center rounded-full bg-danger-soft text-danger"><ShieldAlert className="size-6" aria-hidden /></span>
        <h1 className="text-[24px]">{t("err.forbiddenTitle")}</h1>
        <p className="mt-2 text-muted">{t("err.forbiddenText")}</p>
        <Link href="/dashboard" className="btn btn-primary mt-6">{t("nav.dashboard")}</Link>
      </div>
    </main>
  );
}

