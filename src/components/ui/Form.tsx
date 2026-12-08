"use client";

import { createContext, useActionState, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import type { ActionState, FormAction } from "@/lib/action-types";
import { useT } from "@/lib/i18n/client";
import type { Key } from "@/lib/i18n";
import { useToast } from "./Toast";

const StateCtx = createContext<ActionState>(null);

export function ActionForm({
  action, children, className, resetOnSuccess = false, onSuccess,
}: {
  action: FormAction; children: ReactNode; className?: string; resetOnSuccess?: boolean; onSuccess?: () => void;
}) {
  const [state, formAction] = useActionState(action, null);
  const t = useT();
  const toast = useToast();
  const ref = useRef<HTMLFormElement>(null);
  const lastTs = useRef(0);

  useEffect(() => {
    if (!state || state.ts === lastTs.current) return;
    lastTs.current = state.ts;
    // `state.message` is a key, not prose (Section 6 finding S6-08). `done()` and `failed()` in
    // src/lib/actions.ts both set messageKey, never message; a state carrying a raw `message` came
    // from a helper that no longer exists. Translating it with t() is right either way — t() falls
    // back to the input when the key is unknown — so the only change is that it is now translated
    // at all.
    const text = t((state.messageKey ?? state.message) as Key);
    if (text) toast.push(state.ok ? "success" : "error", text);
    if (state.ok) {
      if (resetOnSuccess) ref.current?.reset();
      onSuccess?.();
    }
  }, [state, t, toast, resetOnSuccess, onSuccess]);

  return (
    <StateCtx.Provider value={state}>
      <form ref={ref} action={formAction} className={className} noValidate={false}>
        {children}
      </form>
    </StateCtx.Provider>
  );
}

export function SubmitButton({
  children, variant = "primary", className = "",
}: { children: ReactNode; variant?: "primary" | "secondary" | "danger"; className?: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} aria-busy={pending} className={`btn btn-${variant} ${className}`}>
      {pending && <span className="size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />}
      {children}
    </button>
  );
}

/**
 * A random key sent with the form so the server can ignore duplicate submissions.
 *
 * S2-008: the key must exist in the FIRST render. It previously started as "" and
 * was filled in a useEffect, so a submit that beat the effect sent a blank key and
 * the server rejected the payment with "Idempotency key is required" — a confusing
 * failure on a form whose whole purpose is safe resubmission. Initialising eagerly
 * keeps the key valid and stable from the very first paint.
 */
export function IdempotencyKey({ name = "idempotency_key" }: { name?: string }) {
  const [key, setKey] = useState<string>(() => crypto.randomUUID());
  const state = useContext(StateCtx);
  const stamp = state?.ok ? state.ts : 0;
  // Rotate to a fresh key only AFTER a successful save, so the same form cannot be
  // replayed but a retry of the same logical submission keeps its key.
  // Intentional: the rotation is driven by a server result (an external system),
  // not derivable during render, and it cannot loop because `stamp` only changes
  // when a new save completes.
  useEffect(() => {
    if (!stamp) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setKey(crypto.randomUUID());
  }, [stamp]);
  return <input type="hidden" name={name} value={key} />;
}

type FieldBase = { name: string; label: string; required?: boolean; hint?: string };

function useFieldBits(name: string, hint?: string) {
  const id = useId();
  const t = useT();
  const state = useContext(StateCtx);
  const errKey = state?.errors?.[name];
  const error = errKey ? t(errKey as Key) : undefined;
  const describedBy = [hint ? `${id}-h` : "", error ? `${id}-e` : ""].filter(Boolean).join(" ") || undefined;
  return { id, error, describedBy };
}

function FieldShell({ id, label, required, hint, error, children }: FieldBase & { id: string; error?: string; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className="label">
        {label}
        {required && <span className="ml-0.5 text-danger" aria-hidden> *</span>}
      </label>
      {children}
      {hint && <p id={`${id}-h`} className="hint">{hint}</p>}
      {error && <p id={`${id}-e`} className="field-error" role="alert">{error}</p>}
    </div>
  );
}

export function TextField({
  name, label, required, hint, type = "text", defaultValue, placeholder, autoComplete, inputMode, min, max, step, maxLength, pattern,
}: FieldBase & {
  type?: string; defaultValue?: string | number; placeholder?: string; autoComplete?: string;
  inputMode?: "text" | "numeric" | "decimal" | "tel" | "email"; min?: string | number; max?: string | number;
  step?: string | number; maxLength?: number; pattern?: string;
}) {
  const { id, error, describedBy } = useFieldBits(name, hint);
  return (
    <FieldShell id={id} name={name} label={label} required={required} hint={hint} error={error}>
      <input
        id={id} name={name} type={type} required={required} defaultValue={defaultValue} placeholder={placeholder}
        autoComplete={autoComplete} inputMode={inputMode} min={min} max={max} step={step} maxLength={maxLength} pattern={pattern}
        className="input" aria-invalid={error ? true : undefined} aria-describedby={describedBy}
      />
    </FieldShell>
  );
}

export function SelectField({
  name, label, required, hint, options, defaultValue, placeholder,
}: FieldBase & { options: { value: string; label: string }[]; defaultValue?: string; placeholder?: string }) {
  const { id, error, describedBy } = useFieldBits(name, hint);
  return (
    <FieldShell id={id} name={name} label={label} required={required} hint={hint} error={error}>
      <select id={id} name={name} required={required} defaultValue={defaultValue ?? ""} className="input pr-8" aria-invalid={error ? true : undefined} aria-describedby={describedBy}>
        {placeholder !== undefined && <option value="">{placeholder}</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
    </FieldShell>
  );
}

export function TextAreaField({ name, label, required, hint, defaultValue, maxLength = 500 }: FieldBase & { defaultValue?: string; maxLength?: number }) {
  const { id, error, describedBy } = useFieldBits(name, hint);
  return (
    <FieldShell id={id} name={name} label={label} required={required} hint={hint} error={error}>
      <textarea id={id} name={name} required={required} defaultValue={defaultValue} maxLength={maxLength} className="input" aria-invalid={error ? true : undefined} aria-describedby={describedBy} />
    </FieldShell>
  );
}

export function CheckField({ name, label, defaultChecked, hint }: {
  name: string; label: string; defaultChecked?: boolean; hint?: ReactNode;
}) {
  // `hint` carries the documents a consent label refers to (Section 6, cycle 12 — S6-18: the
  // register form asked for agreement to the terms and privacy notice while neither document
  // existed and the sentence was not a link). The links render OUTSIDE the <label>, because a label
  // must not contain interactive content other than its own control: nested inside, clicking the
  // link would also toggle the checkbox. The input points at them with aria-describedby, so the
  // accessible name stays the sentence and the description names the documents.
  const id = useId();
  const hintId = `${id}-d`;
  return (
    <div>
      <label htmlFor={id} className="flex cursor-pointer items-start gap-2.5 text-[13.5px]">
        <input
          id={id} type="checkbox" name={name} defaultChecked={defaultChecked}
          aria-describedby={hint ? hintId : undefined}
          className="mt-0.5 size-4 rounded border-line accent-[var(--color-brand)]"
        />
        <span>{label}</span>
      </label>
      {hint && <p id={hintId} className="mt-1 pl-6 text-[13px]">{hint}</p>}
    </div>
  );
}

export function FormSection({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <fieldset className="grid gap-4 border-t border-line py-6 first:border-t-0 first:pt-0 md:grid-cols-[220px_1fr] md:gap-8">
      <legend className="sr-only">{title}</legend>
      <div aria-hidden>
        <h3 className="text-[14px]">{title}</h3>
        {description && <p className="mt-1 text-[12.5px] text-muted">{description}</p>}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">{children}</div>
    </fieldset>
  );
}

