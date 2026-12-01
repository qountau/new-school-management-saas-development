"use client";

import { useActionState, useEffect, useRef, useState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import { Check, Copy, Loader2, MessageCircle } from "lucide-react";
import type { PlatformResult } from "@/lib/platform";

type Act = (prev: PlatformResult, fd: FormData) => Promise<PlatformResult>;

function Submit({ label, tone }: { label: string; tone: "primary" | "danger" }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} aria-busy={pending} className={`btn btn-sm ${tone === "danger" ? "btn-danger" : "btn-primary"}`}>
      {pending && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
      {label}
    </button>
  );
}

/** Shows the outcome of an action; when it carries a one-time link, offers Copy and WhatsApp. */
export function Outcome({ state, ownerLabel }: { state: PlatformResult; ownerLabel?: string }) {
  const [copied, setCopied] = useState(false);
  if (!state) return null;
  return (
    <div role={state.ok ? "status" : "alert"} className={`rounded-md border px-3 py-2.5 text-[13px] ${state.ok ? "border-success/30 bg-success-soft text-ink" : "border-danger/30 bg-danger-soft text-danger"}`}>
      <p>{state.message}</p>
      {state.link && (
        <div className="mt-2 space-y-2">
          <input readOnly value={state.link} onFocus={(e) => e.currentTarget.select()} className="input num text-[12px]" aria-label="One-time setup link" />
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn btn-secondary btn-sm" onClick={async () => { await navigator.clipboard.writeText(state.link!); setCopied(true); setTimeout(() => setCopied(false), 2000); }}>
              {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}{copied ? "Copied" : "Copy link"}
            </button>
            <a className="btn btn-secondary btn-sm" target="_blank" rel="noreferrer"
               href={`https://wa.me/?text=${encodeURIComponent(`Karibu ShuleDesk${ownerLabel ? ` (${ownerLabel})` : ""}. Set your password here (one-time link, valid 72 hours): ${state.link}`)}`}>
              <MessageCircle className="size-3.5" aria-hidden />Send on WhatsApp
            </a>
          </div>
          <p className="text-[12px] text-muted">Share it only with the school owner. It stops working after one use.</p>
        </div>
      )}
    </div>
  );
}

/** Button that opens a confirmation dialog containing a small form. */
export function ActionModal({ action, trigger, title, description, submitLabel, tone = "primary", triggerClass = "btn btn-secondary btn-sm", ownerLabel, children }: {
  action: Act; trigger: string; title: string; description?: string; submitLabel: string; tone?: "primary" | "danger"; triggerClass?: string; ownerLabel?: string; children?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [state, formAction] = useActionState(action, null);
  useEffect(() => { if (state?.ok && !state.link) { const t = setTimeout(() => ref.current?.close(), 1200); return () => clearTimeout(t); } }, [state]);
  return (
    <>
      <button type="button" className={triggerClass} onClick={() => ref.current?.showModal()}>{trigger}</button>
      <dialog ref={ref} className="w-[min(30rem,calc(100vw-2rem))] rounded-[14px] border border-line bg-surface p-0 shadow-xl backdrop:bg-black/40">
        <form action={formAction} className="space-y-4 p-5">
          <div>
            <h3 className="text-[17px] font-semibold">{title}</h3>
            {description && <p className="mt-1 text-[13px] text-muted">{description}</p>}
          </div>
          {!state?.ok && children}
          <Outcome state={state} ownerLabel={ownerLabel} />
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => ref.current?.close()}>{state?.ok ? "Close" : "Cancel"}</button>
            {!state?.ok && <Submit label={submitLabel} tone={tone} />}
          </div>
        </form>
      </dialog>
    </>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block text-[13px]">
      <span className="mb-1 block font-medium">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[12px] text-muted">{hint}</span>}
    </label>
  );
}

export function NewSchoolForm({ action, plans }: { action: Act; plans: { key: string; name: string; price: string }[] }) {
  const [state, formAction] = useActionState(action, null);
  return (
    <form action={formAction} className="space-y-6">
      {/* Remounting the fields after a successful save clears them without effects or manual resets. */}
      <SchoolFields key={state?.ok ? state.ts : 0} plans={plans} />
      <Outcome state={state} ownerLabel="" />
      <div className="flex justify-end"><SubmitBtn /></div>
    </form>
  );
}

function SchoolFields({ plans }: { plans: { key: string; name: string; price: string }[] }) {
  const [slug, setSlug] = useState("");
  const [touched, setTouched] = useState(false);
  const [plan, setPlan] = useState(plans[0]?.key ?? "trial");
  const slugOf = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return (
    <>
      <fieldset className="panel space-y-4 p-5">
        <legend className="sr-only">School owner</legend>
        <h2 className="section-title">1 · School owner</h2>
        <p className="-mt-2 text-[13px] text-muted">You create the owner&apos;s account. They receive a one-time link to choose their own password, then they run their school.</p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Owner full name"><input name="owner_name" required maxLength={120} className="input" autoComplete="off" /></Field>
          <Field label="Owner email" hint="They sign in with this. If it already has an account, that account is reused."><input name="owner_email" type="email" required className="input" autoComplete="off" /></Field>
          <Field label="Owner phone (optional)" hint="Sends the one-time setup link by SMS if Beem is configured."><input name="owner_phone" type="tel" maxLength={30} className="input" inputMode="tel" autoComplete="off" /></Field>
        </div>
      </fieldset>
      <fieldset className="panel space-y-4 p-5">
        <legend className="sr-only">School</legend>
        <h2 className="section-title">2 · School</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="School name"><input name="name" required maxLength={200} className="input" onChange={(e) => { if (!touched) setSlug(slugOf(e.target.value)); }} /></Field>
          <Field label="School address (slug)" hint="Lowercase letters, numbers and hyphens."><input name="slug" value={slug} onChange={(e) => { setTouched(true); setSlug(slugOf(e.target.value)); }} maxLength={60} className="input num" /></Field>
          <Field label="School type">
            <select name="school_type" required defaultValue="" className="input"><option value="" disabled>Select…</option><option value="primary">Primary</option><option value="secondary">Secondary</option><option value="combined">Primary &amp; secondary</option></select>
          </Field>
          <Field label="School phone"><input name="phone" type="tel" maxLength={30} className="input" inputMode="tel" /></Field>
          <Field label="Region"><input name="region" maxLength={100} className="input" /></Field>
          <Field label="District"><input name="district" maxLength={100} className="input" /></Field>
          <div className="sm:col-span-2"><Field label="School email (optional)"><input name="email" type="email" className="input" /></Field></div>
        </div>
      </fieldset>
      <fieldset className="panel space-y-4 p-5">
        <legend className="sr-only">Plan</legend>
        <h2 className="section-title">3 · Plan</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Starting plan">
            <select name="plan" value={plan} onChange={(e) => setPlan(e.target.value)} className="input">
              {plans.map((p) => <option key={p.key} value={p.key}>{p.name} · {p.price}</option>)}
            </select>
          </Field>
          {plan === "trial" && <Field label="Trial length (days)" hint="After this the school sees an expiry notice until you record a payment."><input name="trial_days" type="number" min={1} max={365} defaultValue={30} className="input" /></Field>}
        </div>
      </fieldset>
    </>
  );
}
function SubmitBtn() {
  const { pending } = useFormStatus();
  return <button type="submit" disabled={pending} aria-busy={pending} className="btn btn-primary h-10 px-5">{pending && <Loader2 className="size-4 animate-spin" aria-hidden />}Create school &amp; owner account</button>;
}
