"use client";

import { Check, Circle, Clock, Minus, X, AlertTriangle } from "lucide-react";
import { useT } from "@/components/providers";
import { cn } from "@/lib/format";

type Tone = "success" | "warning" | "danger" | "info" | "neutral";

const TONES: Record<string, Tone> = {
  active: "success", paid: "success", present: "success", approved: "success", confirmed: "success", resolved: "success", trial: "info",
  partial: "warning", late: "warning", submitted: "warning", pending: "warning", on_leave: "warning", open: "info", in_progress: "info", past_due: "warning", excused: "info",
  unpaid: "neutral", draft: "neutral", graduated: "info", transferred: "neutral", archived: "neutral", completed: "neutral",
  overdue: "danger", absent: "danger", suspended: "danger", reversed: "danger", terminated: "danger", cancelled: "danger", closed: "danger", withdrawn: "danger",
};

const toneClass: Record<Tone, string> = {
  success: "bg-success/10 text-success",
  warning: "bg-warning/10 text-warning",
  danger: "bg-danger/10 text-danger",
  info: "bg-info/10 text-info",
  neutral: "bg-[#eef0ed] text-muted",
};

/** Status chip: colour AND icon/text so meaning never relies on colour alone. */
export function StatusBadge({ status, label }: { status: string; label?: string }) {
  const { t } = useT();
  const tone = TONES[status] ?? "neutral";
  const Icon = tone === "success" ? Check : tone === "danger" ? X : tone === "warning" ? AlertTriangle : tone === "info" ? Circle : status === "unpaid" ? Clock : Minus;
  const text = label ?? status.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase());
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-medium whitespace-nowrap", toneClass[tone])}>
      <Icon className="size-3" aria-hidden strokeWidth={3} />
      {t(text)}
    </span>
  );
}

export function Tag({ children }: { children: React.ReactNode }) {
  return <span className="inline-flex items-center rounded-md bg-sage px-1.5 py-0.5 text-[12px] font-medium text-brand">{children}</span>;
}

