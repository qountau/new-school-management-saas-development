import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/lib/format";
import { getI18n } from "@/lib/i18n/server";

/* ── Page heading ── */
export async function PageHeader({ title, description, actions, back }: { title: string; description?: string; actions?: ReactNode; back?: { href: string; label: string } }) {
  const { t } = await getI18n();
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        {back && (
          <Link href={back.href} className="mb-1.5 inline-flex items-center gap-1 text-[13px] text-muted hover:text-brand">
            ← {t(back.label)}
          </Link>
        )}
        <h1 className="text-[26px] leading-tight font-semibold tracking-tight text-balance">{title}</h1>
        {description && <p className="mt-1 max-w-2xl text-[14px] text-muted">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

/* ── Panel (section container) ── */
export function Panel({ title, description, action, children, className, flush }: { title?: string; description?: string; action?: ReactNode; children: ReactNode; className?: string; flush?: boolean }) {
  return (
    <section className={cn("panel", className)}>
      {(title || action) && (
        <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3">
          <div>
            {title && <h2 className="text-[15px] font-semibold">{title}</h2>}
            {description && <p className="mt-0.5 text-[12.5px] text-muted">{description}</p>}
          </div>
          {action}
        </div>
      )}
      <div className={flush ? "" : "px-5 pb-5"}>{children}</div>
    </section>
  );
}

/* ── Metric ── */
export function Metric({ label, value, hint, href, tone, mono = true }: { label: string; value: ReactNode; hint?: ReactNode; href?: string; tone?: "danger" | "success" | "default"; mono?: boolean }) {
  const body = (
    <div className={cn("panel h-full px-5 py-4 transition-colors", href && "hover:border-[#bccbc2]")}>
      <p className="text-[12.5px] font-medium text-muted">{label}</p>
      <p className={cn("mt-1.5 text-[26px] leading-none font-semibold", mono && "num", tone === "danger" && "text-danger", tone === "success" && "text-success")}>{value}</p>
      {hint && <p className="mt-2 text-[12px] text-muted">{hint}</p>}
    </div>
  );
  return href ? (
    <Link href={href} className="block h-full">
      {body}
    </Link>
  ) : (
    body
  );
}

/* ── Empty state ── */
export function EmptyState({ title, description, action, icon }: { title: string; description?: string; action?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-12 text-center">
      {icon && <div className="mb-3 grid size-10 place-items-center rounded-full bg-sage text-brand">{icon}</div>}
      <p className="text-[15px] font-semibold">{title}</p>
      {description && <p className="mt-1 max-w-sm text-[13px] text-muted">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/* ── Form fields (server-safe, uncontrolled) ── */
type Opt = { value: string; label: string };
const fieldId = (name: string) => `f-${name}`;

export function Field({ label, name, hint, required, children }: { label: string; name: string; hint?: string; required?: boolean; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={fieldId(name)} className="label">
        {label}
        {required && <span className="ml-0.5 text-danger" aria-hidden> *</span>}
      </label>
      {children}
      {hint && <p className="mt-1 text-[12px] text-muted">{hint}</p>}
    </div>
  );
}

export function Input({ label, name, type = "text", required, defaultValue, hint, placeholder, min, max, step, autoComplete, maxLength, readOnly }: {
  label: string; name: string; type?: string; required?: boolean; defaultValue?: string | number | null; hint?: string; placeholder?: string;
  min?: string | number; max?: string | number; step?: string | number; autoComplete?: string; maxLength?: number; readOnly?: boolean;
}) {
  return (
    <Field label={label} name={name} hint={hint} required={required}>
      <input id={fieldId(name)} name={name} type={type} required={required} defaultValue={defaultValue ?? undefined} placeholder={placeholder} min={min} max={max} step={step} autoComplete={autoComplete} maxLength={maxLength} readOnly={readOnly} className="input" inputMode={type === "number" ? "decimal" : undefined} />
    </Field>
  );
}

export function Select({ label, name, options, defaultValue, required, placeholder, hint }: { label: string; name: string; options: Opt[]; defaultValue?: string | null; required?: boolean; placeholder?: string; hint?: string }) {
  return (
    <Field label={label} name={name} hint={hint} required={required}>
      <select id={fieldId(name)} name={name} required={required} defaultValue={defaultValue ?? ""} className="input">
        {placeholder !== undefined && <option value="">{placeholder}</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

export function Textarea({ label, name, required, defaultValue, hint, rows = 3, maxLength }: { label: string; name: string; required?: boolean; defaultValue?: string | null; hint?: string; rows?: number; maxLength?: number }) {
  return (
    <Field label={label} name={name} hint={hint} required={required}>
      <textarea id={fieldId(name)} name={name} required={required} defaultValue={defaultValue ?? undefined} rows={rows} maxLength={maxLength} className="input" />
    </Field>
  );
}

export function FormGrid({ children, cols = 2 }: { children: ReactNode; cols?: 1 | 2 | 3 }) {
  return <div className={cn("grid gap-4", cols === 2 && "sm:grid-cols-2", cols === 3 && "sm:grid-cols-3")}>{children}</div>;
}

export function Hidden({ name, value }: { name: string; value: string }) {
  return <input type="hidden" name={name} value={value} />;
}

/* ── Tabs (link based, so every tab is a separately authorised request) ── */
export function Tabs({ items }: { items: { href: string; label: string; active: boolean }[] }) {
  return (
    <nav aria-label="Sections" className="mb-5 flex gap-1 overflow-x-auto border-b border-line">
      {items.map((i) => (
        <Link
          key={i.href}
          href={i.href}
          aria-current={i.active ? "page" : undefined}
          className={cn(
            "relative -mb-px whitespace-nowrap px-3.5 py-2.5 text-[13.5px] font-medium transition-colors",
            i.active ? "text-brand after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-brand" : "text-muted hover:text-ink",
          )}
        >
          {i.label}
        </Link>
      ))}
    </nav>
  );
}

/* ── Alerts ── */
export function Notice({ tone = "info", children }: { tone?: "info" | "warning" | "danger"; children: ReactNode }) {
  const styles = { info: "border-info/30 bg-info/5 text-[#35607f]", warning: "border-warning/30 bg-warning/5 text-[#7e4f14]", danger: "border-danger/30 bg-danger/5 text-danger" };
  return (
    <div role="note" className={cn("mb-5 rounded-panel border px-4 py-3 text-[13.5px]", styles[tone])}>
      {children}
    </div>
  );
}

