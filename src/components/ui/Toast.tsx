"use client";

import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { CircleAlert, CircleCheck, X } from "lucide-react";
import { useT } from "@/lib/i18n/client";

type Tone = "success" | "error";
type Item = { id: number; tone: Tone; text: string };
const ToastCtx = createContext<{ push: (tone: Tone, text: string) => void } | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Item[]>([]);
  const next = useRef(1);
  const t = useT();

  const dismiss = useCallback((id: number) => setItems((l) => l.filter((i) => i.id !== id)), []);
  const push = useCallback(
    (tone: Tone, text: string) => {
      const id = next.current++;
      setItems((l) => [...l.slice(-3), { id, tone, text }]);
      window.setTimeout(() => dismiss(id), tone === "error" ? 7000 : 4500);
    },
    [dismiss],
  );
  const value = useMemo(() => ({ push }), [push]);

  return (
    <ToastCtx.Provider value={value}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-20 z-[60] flex flex-col items-center gap-2 px-4 md:bottom-6 md:items-end md:px-6" aria-live="polite" aria-atomic="false">
        {items.map((i) => (
          <div
            key={i.id}
            role={i.tone === "error" ? "alert" : "status"}
            className="toast-enter pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-[10px] border border-line bg-surface px-3.5 py-3 text-[13.5px] shadow-[var(--shadow-overlay)]"
          >
            {i.tone === "success" ? (
              <CircleCheck className="mt-0.5 size-[18px] shrink-0 text-success" aria-hidden />
            ) : (
              <CircleAlert className="mt-0.5 size-[18px] shrink-0 text-danger" aria-hidden />
            )}
            <p className="flex-1 text-ink">{i.text}</p>
            <button type="button" onClick={() => dismiss(i.id)} aria-label={t("common.dismiss")} className="rounded p-0.5 text-muted hover:text-ink">
              <X className="size-4" aria-hidden />
            </button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export function useToast() {
  const v = useContext(ToastCtx);
  if (!v) throw new Error("useToast must be used inside ToastProvider");
  return v;
}

