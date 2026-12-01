import type { Key, T } from "@/lib/i18n";

type Tone = "neutral" | "success" | "warning" | "danger" | "info";

/** Real system states only. The label always carries the meaning; colour is secondary. */
const TONES: Record<string, Tone> = {
  active: "success", enrolled: "success", paid: "success", present: "success", confirmed: "success", recorded: "success", accepted: "success",
  pending: "warning", partially_paid: "warning", late: "warning", unpaid: "neutral", on_leave: "warning", under_review: "warning", submitted: "info",
  suspended: "danger", overdue: "danger", absent: "danger", reversed: "danger", void: "danger", voided: "danger", terminated: "danger", rejected: "danger",
  excused: "info", transferred: "info", graduated: "info", withdrawn: "neutral", archived: "neutral", closed: "neutral", inactive: "neutral",
  promoted: "info", repeated: "warning", completed: "info", left: "neutral",
};

export function StatusBadge({ status, t }: { status: string; t: T }) {
  const key = `status.${status}` as Key;
  return <span className={`badge badge-${TONES[status] ?? "neutral"}`}>{t(key)}</span>;
}

