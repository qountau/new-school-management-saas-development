"use client";

import { useState } from "react";
import { useT } from "@/components/providers";
import { cn } from "@/lib/format";

const OPTIONS = [
  { v: "present", label: "Present", on: "bg-success text-white border-success" },
  { v: "absent", label: "Absent", on: "bg-danger text-white border-danger" },
  { v: "late", label: "Late", on: "bg-warning text-white border-warning" },
  { v: "excused", label: "Excused", on: "bg-info text-white border-info" },
] as const;

export function AttendanceRegister({ students }: { students: { id: string; name: string; admissionNo: string }[] }) {
  const { t } = useT();
  const [state, setState] = useState<Record<string, string>>(() => Object.fromEntries(students.map((s) => [s.id, "present"])));
  const counts = OPTIONS.map((o) => ({ ...o, n: Object.values(state).filter((x) => x === o.v).length }));

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-[13px]">
          {counts.map((c) => (
            <span key={c.v} className="text-muted">
              {t(c.label)} <strong className="num text-ink">{c.n}</strong>
            </span>
          ))}
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setState(Object.fromEntries(students.map((s) => [s.id, "present"])))}>
          {t("att.markAllPresent")}
        </button>
      </div>
      <ul className="divide-y divide-line/70">
        {students.map((s, i) => (
          <li key={s.id} className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="truncate text-[14px] font-medium">
                <span className="num mr-2 text-[12px] text-muted">{i + 1}.</span>
                {s.name}
              </p>
              <p className="num text-[12px] text-muted">{s.admissionNo}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <fieldset className="inline-flex overflow-hidden rounded-ctl border border-line" aria-label={s.name}>
                {OPTIONS.map((o) => (
                  <label key={o.v} className={cn("cursor-pointer border-r border-line px-3 py-1.5 text-[12.5px] font-medium transition-colors select-none last:border-r-0 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-brand", state[s.id] === o.v ? o.on : "bg-surface text-muted hover:bg-sage")}>
                    <input type="radio" className="sr-only" name={`status_${s.id}`} value={o.v} checked={state[s.id] === o.v} onChange={() => setState((p) => ({ ...p, [s.id]: o.v }))} />
                    {t(o.label)}
                  </label>
                ))}
              </fieldset>
              {state[s.id] !== "present" && (
                <input name={`note_${s.id}`} maxLength={200} placeholder={t("common.noteOptional")} aria-label={`${t("common.note")} — ${s.name}`} className="input anim-fade !h-8 !w-44 !text-[13px]" />
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

