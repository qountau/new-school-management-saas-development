"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";

/** Keeps the public payment page live: polls the status endpoint while the
 *  order is still open and refreshes the page when the gateway answers. */
export function StatusPoller({
  token, initialStatus, autoLabel, checkLabel, active,
}: {
  token: string;
  initialStatus: string;
  autoLabel: string;
  checkLabel: string;
  active: boolean;
}) {
  const [status, setStatus] = useState(initialStatus);
  const [busy, setBusy] = useState(false);
  const router = useRouter();

  const check = useCallback(async () => {
    setBusy(true);
    try {
      const r = await fetch(`/api/payments/status/${token}`, { cache: "no-store" });
      if (r.ok) {
        const j = (await r.json()) as { status: string };
        setStatus((prev) => {
          if (j.status !== prev) router.refresh();
          return j.status;
        });
      }
    } catch {
      // transient network errors: the next interval retries
    } finally {
      setBusy(false);
    }
  }, [token, router]);

  useEffect(() => {
    if (!active || (status !== "pending" && status !== "processing")) return;
    const id = setInterval(check, 7000);
    return () => clearInterval(id);
  }, [active, status, check]);

  if (!active) return null;
  return (
    <div className="flex flex-wrap items-center gap-3">
      <span className="text-sm text-muted">{autoLabel}</span>
      <button type="button" onClick={check} disabled={busy} className="btn btn-secondary" aria-busy={busy}>
        {busy && <span className="size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />}
        {checkLabel}
      </button>
    </div>
  );
}
