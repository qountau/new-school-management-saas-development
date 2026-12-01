"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { translate, type Locale } from "@/lib/i18n/core";
import { CheckCircle2, Info, XCircle, X } from "lucide-react";

/* ── i18n ── */
type I18nValue = { locale: Locale; t: (key: string, vars?: Record<string, string | number>) => string };
const I18nContext = createContext<I18nValue>({ locale: "en", t: (k) => k });
export const useT = () => useContext(I18nContext);

/* ── toasts ── */
type Toast = { id: number; kind: "success" | "error" | "info"; text: string };
type ToastApi = { push: (kind: Toast["kind"], text: string) => void };
const ToastContext = createContext<ToastApi>({ push: () => undefined });
export const useToast = () => useContext(ToastContext);

export function Providers({ locale, messages, children }: { locale: Locale; messages: Record<string, string>; children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const i18n = useMemo<I18nValue>(() => ({ locale, t: (k, v) => translate(messages, k, v) }), [locale, messages]);

  const push = useCallback((kind: Toast["kind"], text: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, kind, text }]);
    // Messages that carry a one-time password stay visible long enough to be copied.
    const ms = /password/i.test(text) && text.length > 40 ? 45000 : kind === "error" ? 7000 : 4000;
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), ms);
  }, []);
  const api = useMemo(() => ({ push }), [push]);

  return (
    <I18nContext.Provider value={i18n}>
      <ToastContext.Provider value={api}>
        {children}
        <div aria-live="polite" role="status" className="no-print pointer-events-none fixed right-4 bottom-20 z-[100] flex w-[min(92vw,360px)] flex-col gap-2 md:bottom-4">
          {toasts.map((t) => (
            <div
              key={t.id}
              className="anim-toast pointer-events-auto flex items-start gap-3 rounded-panel border border-line bg-surface px-3.5 py-3 text-[13.5px] shadow-[var(--shadow-pop)]"
            >
              {t.kind === "success" && <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />}
              {t.kind === "error" && <XCircle className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden />}
              {t.kind === "info" && <Info className="mt-0.5 size-4 shrink-0 text-info" aria-hidden />}
              <p className="flex-1 leading-snug">{t.text}</p>
              <button
                type="button"
                aria-label="Dismiss"
                className="text-muted hover:text-ink"
                onClick={() => setToasts((all) => all.filter((x) => x.id !== t.id))}
              >
                <X className="size-4" />
              </button>
            </div>
          ))}
        </div>
      </ToastContext.Provider>
    </I18nContext.Provider>
  );
}

