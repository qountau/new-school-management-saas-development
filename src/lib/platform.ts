// Shared labels, types and small helpers for the platform console (server + client safe).
export type PlatformResult = { ok: boolean; message: string; link?: string; ts: number } | null;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type Tone = "success" | "warning" | "danger" | "info" | "neutral";

export const SCHOOL_STATUS: Record<string, { label: string; tone: Tone }> = {
  active: { label: "Active", tone: "success" },
  pending: { label: "Pending", tone: "warning" },
  suspended: { label: "Suspended", tone: "danger" },
  closed: { label: "Closed (archived)", tone: "neutral" },
};

export const ACCESS_STATE: Record<string, { label: string; tone: Tone }> = {
  trial: { label: "Trial", tone: "info" },
  active: { label: "Active", tone: "success" },
  grace: { label: "Grace period", tone: "warning" },
  past_due: { label: "Past due", tone: "danger" },
  expired: { label: "Expired", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  none: { label: "No subscription", tone: "neutral" },
};

/** Mirrors school_access_state() in SQL so list rows need no extra query. */
export function accessState(plan: string | null, status: string | null, renewsOn: string | null): string {
  if (!status) return "none";
  if (status === "cancelled" || status === "expired" || status === "past_due") return status;
  const days = renewsOn ? Math.round((Date.parse(`${renewsOn.slice(0, 10)}T00:00:00Z`) - Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z")) / 86400000) : null;
  if (plan === "trial") return days === null || days >= 0 ? "trial" : "expired";
  if (days === null || days >= 0) return "active";
  return days >= -7 ? "grace" : "past_due";
}

/** Same state machine as platform_transition_school(). The database is the authority. */
export const TRANSITIONS: Record<string, string[]> = {
  pending: ["active", "closed"],
  active: ["suspended", "closed"],
  suspended: ["active", "closed"],
  closed: ["suspended"],
};
export const NEEDS_REASON = new Set(["suspended", "closed"]);

export function transitionLabel(from: string, to: string): string {
  if (from === "pending" && to === "active") return "Approve";
  if (from === "closed") return "Restore";
  if (to === "active") return "Activate";
  if (to === "suspended") return "Suspend";
  return "Close (archive)";
}

export const AUDIT_LABEL: Record<string, string> = {
  "platform.school_created": "School created",
  "platform.school_status_changed": "Status changed",
  "platform.plan_changed": "Plan changed",
  "platform.plan_payment_recorded": "Plan payment recorded",
  "owner.setup_link_issued": "Owner setup link issued",
  "owner.account_created": "Owner account created",
};
export const auditLabel = (a: string) => AUDIT_LABEL[a] ?? a.replace(/^platform\./, "").replace(/[._]/g, " ");
