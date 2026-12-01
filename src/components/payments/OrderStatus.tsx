import { makePaymentsT, type PaymentsKey } from "@/lib/i18n/payments";
import type { Lang } from "@/lib/i18n";

/** Badge for gateway order statuses, using the module's own labels. */
const TONES: Record<string, string> = {
  paid: "badge-success", pending: "badge-warning", processing: "badge-warning",
  failed: "badge-danger", cancelled: "badge-danger", expired: "badge-danger",
};

export function OrderStatusBadge({ status, lang }: { status: string; lang: Lang }) {
  const t = makePaymentsT(lang);
  const key = `pstat.${status}` as PaymentsKey;
  return <span className={`badge ${TONES[status] ?? "badge-neutral"}`}>{t(key)}</span>;
}
