"use client";

import { useState } from "react";

/** Read-only link field with a copy button (share the payment link with a parent). */
export function CopyField({
  value, copyLabel, copiedLabel, failLabel,
}: {
  value: string;
  copyLabel: string;
  copiedLabel: string;
  failLabel: string;
}) {
  const [msg, setMsg] = useState<string | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setMsg(copiedLabel);
    } catch {
      setMsg(failLabel);
    }
    setTimeout(() => setMsg(null), 2500);
  };
  return (
    <div>
      <div className="flex flex-wrap gap-2">
        <input
          readOnly value={value}
          onFocus={(e) => e.currentTarget.select()}
          className="input min-w-0 flex-1 font-mono text-[13px]"
          aria-label={copyLabel}
        />
        <button type="button" onClick={copy} className="btn btn-secondary shrink-0">{copyLabel}</button>
      </div>
      <p className="mt-1 text-[12px] font-medium text-muted" role="status">{msg}</p>
    </div>
  );
}
