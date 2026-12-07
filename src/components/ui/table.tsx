import Link from "next/link";
import type { ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight } from "lucide-react";
import { getI18n } from "@/lib/i18n/server";

export type Params = Record<string, string | undefined>;

export function hrefWith(path: string, params: Params, patch: Params): string {
  const merged = { ...params, ...patch };
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(merged)) if (v) qs.set(k, v);
  const s = qs.toString();
  return s ? `${path}?${s}` : path;
}

export function Table({ children, minWidth = 640 }: { children: ReactNode; minWidth?: number }) {
  return (
    <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Data table">
      <table className="data-table" style={{ minWidth }}>
        {children}
      </table>
    </div>
  );
}

export function SortTh({ label, field, path, params, className }: { label: string; field: string; path: string; params: Params; className?: string }) {
  const active = params.sort === field;
  const dir = params.dir === "desc" ? "desc" : "asc";
  const next = active && dir === "asc" ? "desc" : "asc";
  return (
    <th className={className} aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : "none"}>
      <Link href={hrefWith(path, params, { sort: field, dir: next, page: undefined })} className="inline-flex items-center gap-1 hover:text-ink">
        {label}
        {active && (dir === "asc" ? <ArrowUp className="size-3" aria-hidden /> : <ArrowDown className="size-3" aria-hidden />)}
      </Link>
    </th>
  );
}

export async function Pagination({ path, params, page, pageSize, total }: { path: string; params: Params; page: number; pageSize: number; total: number }) {
  const { t } = await getI18n();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <div className="flex items-center justify-between gap-3 border-t border-line px-4 py-3 text-[13px] text-muted">
      <p>{t("Showing {from}–{to} of {total}", { from, to, total })}</p>
      <div className="flex items-center gap-1">
        {page > 1 ? (
          <Link className="btn btn-secondary btn-sm !px-2" aria-label={t("common.previous")} href={hrefWith(path, params, { page: String(page - 1) })}>
            <ChevronLeft className="size-4" />
          </Link>
        ) : (
          <span className="btn btn-secondary btn-sm !px-2 opacity-40" aria-hidden>
            <ChevronLeft className="size-4" />
          </span>
        )}
        <span className="px-2 num">
          {page}/{pages}
        </span>
        {page < pages ? (
          <Link className="btn btn-secondary btn-sm !px-2" aria-label={t("common.next")} href={hrefWith(path, params, { page: String(page + 1) })}>
            <ChevronRight className="size-4" />
          </Link>
        ) : (
          <span className="btn btn-secondary btn-sm !px-2 opacity-40" aria-hidden>
            <ChevronRight className="size-4" />
          </span>
        )}
      </div>
    </div>
  );
}

export function pageOf(params: Params, size = 20) {
  const page = Math.max(1, Number(params.page) || 1);
  return { page, size, offset: (page - 1) * size };
}

