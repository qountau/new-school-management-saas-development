import Link from "next/link";
import type { ReactNode } from "react";
import { CircleAlert, Inbox, TrendingDown, TrendingUp } from "lucide-react";
import type { T } from "@/lib/i18n";

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        <h1 className="text-[26px] leading-tight sm:text-[28px]">{title}</h1>
        {description && <p className="mt-1 max-w-2xl text-[14px] text-muted">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Section({ title, description, actions, children, className = "" }: {
  title?: string; description?: string; actions?: ReactNode; children: ReactNode; className?: string;
}) {
  return (
    <section className={`panel ${className}`}>
      {(title || actions) && (
        <header className="flex items-center justify-between gap-3 border-b border-line px-5 py-3.5">
          <div>
            {title && <h2 className="section-title">{title}</h2>}
            {description && <p className="text-[12.5px] text-muted">{description}</p>}
          </div>
          {actions}
        </header>
      )}
      {children}
    </section>
  );
}

export function EmptyState({ title, description, action }: { title: string; description?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-12 text-center">
      <span className="mb-3 grid size-10 place-items-center rounded-full bg-sage text-brand"><Inbox className="size-5" aria-hidden /></span>
      <p className="text-[14.5px] font-semibold">{title}</p>
      {description && <p className="mt-1 max-w-sm text-[13px] text-muted">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorState({ title, description }: { title: string; description?: string }) {
  return (
    <div role="alert" className="flex flex-col items-center px-6 py-12 text-center">
      <span className="mb-3 grid size-10 place-items-center rounded-full bg-danger-soft text-danger"><CircleAlert className="size-5" aria-hidden /></span>
      <p className="text-[14.5px] font-semibold">{title}</p>
      {description && <p className="mt-1 max-w-sm text-[13px] text-muted">{description}</p>}
    </div>
  );
}

export function Metric({ label, value, sub, delta, tone = "default", index = 0 }: {
  label: string; value: ReactNode; sub?: string; delta?: { value: string; up: boolean; good?: boolean }; tone?: "default" | "danger" | "success"; index?: number;
}) {
  return (
    <div className="panel px-5 py-4" style={{ ["--i" as string]: index }}>
      <p className="text-[12.5px] font-medium text-muted">{label}</p>
      <p className={`num mt-1.5 text-[24px] font-medium leading-none ${tone === "danger" ? "text-danger" : tone === "success" ? "text-success" : "text-ink"}`}>{value}</p>
      <div className="mt-2 flex min-h-5 items-center gap-2 text-[12px] text-muted">
        {delta && (
          <span className={`inline-flex items-center gap-1 font-medium ${delta.good === false ? "text-danger" : "text-success"}`}>
            {delta.up ? <TrendingUp className="size-3.5" aria-hidden /> : <TrendingDown className="size-3.5" aria-hidden />}
            {delta.value}
          </span>
        )}
        {sub && <span>{sub}</span>}
      </div>
    </div>
  );
}

export function Tabs({ items, current }: { items: { href: string; label: string; id: string }[]; current: string }) {
  return (
    <nav className="mb-6 flex gap-1 overflow-x-auto border-b border-line" aria-label="Tabs">
      {items.map((i) => (
        <Link key={i.id} href={i.href} className="tab" aria-current={i.id === current ? "page" : undefined} prefetch={false}>
          {i.label}
        </Link>
      ))}
    </nav>
  );
}

export function Pagination({ page, total, pageSize, params, basePath, t }: {
  page: number; total: number; pageSize: number; params: Record<string, string | undefined>; basePath: string; t: T;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const href = (p: number) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v && k !== "page") q.set(k, v);
    if (p > 1) q.set("page", String(p));
    const s = q.toString();
    return s ? `${basePath}?${s}` : basePath;
  };
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <div className="flex items-center justify-between gap-3 border-t border-line px-4 py-3 text-[13px] text-muted">
      <p>{t("common.showing", { from, to, total })}</p>
      <div className="flex items-center gap-1.5">
        {page > 1 ? <Link className="btn btn-secondary btn-sm" href={href(page - 1)}>{t("common.previous")}</Link> : <span className="btn btn-secondary btn-sm opacity-50" aria-disabled>{t("common.previous")}</span>}
        <span className="px-2 num">{page}/{pages}</span>
        {page < pages ? <Link className="btn btn-secondary btn-sm" href={href(page + 1)}>{t("common.next")}</Link> : <span className="btn btn-secondary btn-sm opacity-50" aria-disabled>{t("common.next")}</span>}
      </div>
    </div>
  );
}

/** Sortable column header: a plain link, so sorting works without client JavaScript. */
export function SortTh({ label, field, sort, dir, basePath, params, className = "" }: {
  label: string; field: string; sort?: string; dir?: string; basePath: string; params: Record<string, string | undefined>; className?: string;
}) {
  const active = sort === field;
  const nextDir = active && dir === "asc" ? "desc" : "asc";
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v && k !== "page" && k !== "sort" && k !== "dir") q.set(k, v);
  q.set("sort", field);
  q.set("dir", nextDir);
  return (
    <th scope="col" className={className} aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : undefined}>
      <Link href={`${basePath}?${q.toString()}`} className="inline-flex items-center gap-1 hover:text-ink" prefetch={false}>
        {label}
        <span aria-hidden className={active ? "text-brand" : "opacity-30"}>{active && dir === "desc" ? "↓" : "↑"}</span>
      </Link>
    </th>
  );
}

export function Avatar({ name, size = 36 }: { name: string; size?: number }) {
  const p = name.trim().split(/\s+/).filter(Boolean);
  const ini = ((p[0]?.[0] ?? "") + (p.length > 1 ? (p[p.length - 1]?.[0] ?? "") : "")).toUpperCase() || "?";
  return (
    <span aria-hidden className="grid shrink-0 place-items-center rounded-full bg-sage font-semibold text-brand" style={{ width: size, height: size, fontSize: size * 0.36 }}>
      {ini}
    </span>
  );
}

