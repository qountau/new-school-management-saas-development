"use client";

import { ErrorState } from "@/components/ui/Blocks";
import { useT } from "@/lib/i18n/client";

export default function ErrorBoundary({ reset }: { error: Error; reset: () => void }) {
  const t = useT();
  return (
    <div className="panel">
      <ErrorState title={t("err.pageTitle")} description={t("err.generic")} />
      <div className="flex justify-center pb-10"><button type="button" onClick={reset} className="btn btn-secondary">{t("common.retry")}</button></div>
    </div>
  );
}

