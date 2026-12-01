"use client";

import { Printer } from "lucide-react";
import { useT } from "@/components/providers";

export function PrintButton({ label = "Print / Save as PDF" }: { label?: string }) {
  const { t } = useT();
  return (
    <button type="button" className="btn btn-secondary no-print" onClick={() => window.print()}>
      <Printer className="size-4" /> {t(label)}
    </button>
  );
}

