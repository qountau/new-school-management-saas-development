import type { AccessState } from "@/dal/subscription";
import type { T } from "@/lib/i18n";

/** Shown to school owners and head teachers only; staff and parents never see billing messages. */
export function SubscriptionBanner({ access, t }: { access: AccessState; t: T }) {
  const d = access.days_left ?? null;
  let tone: "info" | "warning" | "danger" | null = null;
  let text = "";
  if (access.state === "trial" && d !== null && d <= 7) { tone = d <= 2 ? "warning" : "info"; text = d <= 0 ? t("sub.trialEndsToday") : t("sub.trialEnds", { n: d }); }
  else if (access.state === "grace") { tone = "warning"; text = t("sub.grace"); }
  else if (access.state === "past_due") { tone = "danger"; text = t("sub.pastDue"); }
  else if (access.state === "expired") { tone = "danger"; text = t("sub.expired"); }
  if (!tone) return null;
  const cls = tone === "danger" ? "border-danger/30 bg-danger-soft text-danger" : tone === "warning" ? "border-warning/30 bg-warning-soft text-warning" : "border-info/30 bg-info-soft text-info";
  return <div role="status" className={`mb-5 rounded-lg border px-4 py-3 text-[13.5px] font-medium ${cls}`}>{text}</div>;
}
