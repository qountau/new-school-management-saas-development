"use client";

import { useActionState, useEffect, useRef, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import type { ActionState } from "@/lib/action-types";
import { useT, useToast } from "@/components/providers";
import type { Key } from "@/lib/i18n";

type Action = (prev: ActionState, formData: FormData) => Promise<ActionState>;

export function SubmitButton({ label, className = "btn btn-primary", pendingLabel, disabled }: { label: string; className?: string; pendingLabel?: string; disabled?: boolean }) {
  const { pending } = useFormStatus();
  const { t } = useT();
  return (
    <button type="submit" className={className} disabled={pending || disabled} aria-busy={pending}>
      {pending && <Loader2 className="size-4 animate-spin" aria-hidden />}
      {pending ? t(pendingLabel ?? "Saving…") : label}
    </button>
  );
}

/**
 * Generic form wrapper for server actions: prevents double submits, shows inline
 * and toast feedback, resets on success, optionally redirects.
 */
export function ActionForm({
  action,
  children,
  className,
  submitLabel,
  submitClass,
  pendingLabel,
  resetOnSuccess = true,
  hideSubmit = false,
  onSuccess,
  footer,
  refresh = true,
}: {
  action: Action;
  children: ReactNode;
  className?: string;
  submitLabel?: string;
  submitClass?: string;
  pendingLabel?: string;
  resetOnSuccess?: boolean;
  hideSubmit?: boolean;
  onSuccess?: () => void;
  footer?: ReactNode;
  refresh?: boolean;
}) {
  const [state, formAction] = useActionState(action, null);
  const ref = useRef<HTMLFormElement>(null);
  const router = useRouter();
  const toast = useToast();
  const { t } = useT();
  const handled = useRef<number | null>(null);
  // The banner summarises a failed action for a screen reader and for anyone who cannot connect a
  // toast to the form they are looking at. Field-level messages stay on their fields.
  const summary = !state || state.ok
    ? null
    : state.messageKey
      ? t(state.messageKey)
      : state.errors
        ? t("err.fixFields")
        : state.message
          ? t(state.message as Key)
          : t("err.generic");

  useEffect(() => {
    if (!state || handled.current === state.ts) return;
    handled.current = state.ts;
    if (state.ok) {
      toast.push("success", t((state.messageKey ?? "form.saved") as Key));
      if (resetOnSuccess) ref.current?.reset();
      onSuccess?.();
      if (refresh) router.refresh();
    } else {
      // Inline errors are already attached to their fields. The toast carries the general failure
      // only when the server did not say anything more specific (finding S6-08).
      if (!state.errors && !state.messageKey) toast.push("error", t("err.generic"));
    }
  }, [state, toast, t, resetOnSuccess, onSuccess, router, refresh]);

  return (
    <form ref={ref} action={formAction} className={className}>
      {children}
      {state && !state.ok && summary && (
        <p role="alert" className="mt-3 rounded-ctl border border-danger/25 bg-danger/5 px-3 py-2 text-[13px] text-danger">
          {summary}
        </p>
      )}
      {!hideSubmit && (
        <div className="mt-4 flex items-center gap-2">
          <SubmitButton label={t(submitLabel ?? "Save")} className={submitClass} pendingLabel={pendingLabel} />
          {footer}
        </div>
      )}
    </form>
  );
}

