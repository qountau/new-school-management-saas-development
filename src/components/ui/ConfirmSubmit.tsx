"use client";

import { useEffect, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { SubmitButton } from "./Form";

function CloseWhenDone({ dialog }: { dialog: React.RefObject<HTMLDialogElement | null> }) {
  const { pending } = useFormStatus();
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !pending) dialog.current?.close();
    was.current = pending;
  }, [pending, dialog]);
  return null;
}

/**
 * Two-step submit for important financial actions: the user first reviews a plain-language
 * summary of exactly what will be submitted, then confirms. Lives INSIDE the <form>.
 */
export function ConfirmSubmit({ fields, title, description, reviewLabel, confirmLabel, cancelLabel }: {
  fields: { name: string; label: string }[]; title: string; description: string; reviewLabel: string; confirmLabel: string; cancelLabel: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [rows, setRows] = useState<{ label: string; value: string }[]>([]);

  const review = (e: React.MouseEvent<HTMLButtonElement>) => {
    const form = e.currentTarget.form;
    if (!form || !form.reportValidity()) return;
    setRows(fields.map((f) => {
      const el = form.elements.namedItem(f.name);
      let value = "";
      if (el instanceof HTMLSelectElement) value = el.selectedOptions[0]?.text ?? "";
      else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) value = el.value;
      return { label: f.label, value: value.trim() || "—" };
    }));
    ref.current?.showModal();
  };

  return (
    <>
      <button type="button" className="btn btn-primary" onClick={review}>{reviewLabel}</button>
      <dialog ref={ref} className="modal" aria-label={title}>
        <div className="p-5">
          <h2 className="text-[17px]">{title}</h2>
          <p className="mt-1 text-[13.5px] text-muted">{description}</p>
          <dl className="mt-4 divide-y divide-line/70 rounded-[10px] border border-line">
            {rows.map((r) => (
              <div key={r.label} className="flex justify-between gap-4 px-4 py-2.5 text-[13.5px]"><dt className="text-muted">{r.label}</dt><dd className="num text-right font-medium">{r.value}</dd></div>
            ))}
          </dl>
        </div>
        <div className="flex justify-end gap-2 border-t border-line bg-canvas/60 px-5 py-3">
          <button type="button" className="btn btn-secondary" onClick={() => ref.current?.close()}>{cancelLabel}</button>
          <SubmitButton>{confirmLabel}</SubmitButton>
        </div>
        <CloseWhenDone dialog={ref} />
      </dialog>
    </>
  );
}

