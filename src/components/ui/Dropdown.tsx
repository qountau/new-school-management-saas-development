"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

export function Dropdown({
  trigger, label, children, align = "right", triggerClassName = "btn btn-secondary", width = "w-60",
}: {
  trigger: ReactNode; label: string; children: ReactNode; align?: "left" | "right"; triggerClassName?: string; width?: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={root} className="relative">
      <button type="button" className={triggerClassName} aria-haspopup="menu" aria-expanded={open} aria-controls={id} aria-label={label} onClick={() => setOpen((o) => !o)}>
        {trigger}
      </button>
      {open && (
        <div
          id={id} role="menu"
          className={`menu-enter absolute z-40 mt-2 ${width} ${align === "right" ? "right-0" : "left-0"} rounded-[10px] border border-line bg-surface p-1.5 shadow-[var(--shadow-overlay)]`}
          onClick={(e) => { if ((e.target as HTMLElement).closest("a,button[type=submit]")) setOpen(false); }}
        >
          {children}
        </div>
      )}
    </div>
  );
}

