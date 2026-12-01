"use client";

import { useCallback, useId, useRef, type ReactNode } from "react";
import type { FormAction } from "@/lib/action-types";
import { useT } from "@/lib/i18n/client";
import { ActionForm, SubmitButton } from "./Form";

/** Native <dialog>: focus trap, Esc to close and screen-reader semantics come from the browser. */
export function ActionDialog({
  action, title, description, trigger, submitLabel, variant = "primary", triggerClassName = "btn btn-secondary btn-sm", children,
}: {
  action: FormAction; title: string; description?: string; trigger: ReactNode; submitLabel: string;
  variant?: "primary" | "danger"; triggerClassName?: string; children?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const t = useT();
  const close = useCallback(() => ref.current?.close(), []);

  return (
    <>
      <button type="button" className={triggerClassName} onClick={() => ref.current?.showModal()}>
        {trigger}
      </button>
      <dialog
        ref={ref} className="modal" aria-labelledby={titleId}
        onClick={(e) => { if (e.target === ref.current) close(); }}
      >
        <ActionForm action={action} onSuccess={close} resetOnSuccess>
          <div className="p-5">
            <h2 id={titleId} className="text-[17px]">{title}</h2>
            {description && <p className="mt-1 text-[13.5px] text-muted">{description}</p>}
            <div className="mt-4 grid gap-4">{children}</div>
          </div>
          <div className="flex justify-end gap-2 border-t border-line bg-canvas/60 px-5 py-3">
            <button type="button" className="btn btn-secondary" onClick={close}>{t("common.cancel")}</button>
            <SubmitButton variant={variant}>{submitLabel}</SubmitButton>
          </div>
        </ActionForm>
      </dialog>
    </>
  );
}

