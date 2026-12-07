"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Search, X } from "lucide-react";
import { useT } from "@/components/providers";

type Filter = { name: string; label: string; options: { value: string; label: string }[] };

/** URL-driven search + filters. The server page reads the params and queries. */
export function FilterBar({ placeholder = "Search…", filters = [], search = true }: { placeholder?: string; filters?: Filter[]; search?: boolean }) {
  const router = useRouter();
  const path = usePathname();
  const sp = useSearchParams();
  const { t } = useT();
  const [q, setQ] = useState(sp.get("q") ?? "");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  function update(name: string, value: string) {
    const next = new URLSearchParams(sp.toString());
    if (value) next.set(name, value);
    else next.delete(name);
    next.delete("page");
    const qs = next.toString();
    router.replace(qs ? `${path}?${qs}` : path, { scroll: false });
  }

  useEffect(() => () => clearTimeout(timer.current), []);

  const active = [...sp.keys()].some((k) => k !== "tab" && k !== "sort" && k !== "dir" && k !== "page");

  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
      {search && (
        <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
          <input
            type="search"
            value={q}
            aria-label={t("common.search")}
            placeholder={t(placeholder)}
            className="input !h-9 !pl-9"
            onChange={(e) => {
              setQ(e.target.value);
              clearTimeout(timer.current);
              timer.current = setTimeout(() => update("q", e.target.value.trim()), 300);
            }}
          />
        </div>
      )}
      {filters.map((f) => (
        <select key={f.name} aria-label={f.label} value={sp.get(f.name) ?? ""} onChange={(e) => update(f.name, e.target.value)} className="input !h-9 !w-auto min-w-[130px]">
          <option value="">{f.label}</option>
          {f.options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      ))}
      {active && (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => {
            setQ("");
            router.replace(path, { scroll: false });
          }}
        >
          <X className="size-3.5" /> {t("common.clear")}
        </button>
      )}
    </div>
  );
}

