"use client";

import { AlertTriangle } from "lucide-react";
import { useT } from "@/components/providers";

export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const { t } = useT();
  return (
    <div className="grid min-h-[60dvh] place-items-center px-6">
      <div className="max-w-sm text-center">
        <div className="mx-auto mb-4 grid size-11 place-items-center rounded-full bg-danger/10 text-danger">
          <AlertTriangle className="size-5" aria-hidden />
        </div>
        <h1 className="text-lg font-semibold">{t("err.crashTitle")}</h1>
        <p className="mt-1 text-[14px] text-muted">{t("err.crashBody")}</p>
        <button type="button" onClick={reset} className="btn btn-primary mt-5">
          {t("err.tryAgain")}
        </button>
      </div>
    </div>
  );
}

