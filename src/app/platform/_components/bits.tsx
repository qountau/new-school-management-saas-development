import { ACCESS_STATE, SCHOOL_STATUS, accessState, type Tone } from "@/lib/platform";

export function Badge({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}
export function SchoolStatusBadge({ status }: { status: string }) {
  const s = SCHOOL_STATUS[status] ?? { label: status, tone: "neutral" as Tone };
  return <Badge tone={s.tone}>{s.label}</Badge>;
}
export function AccessBadge({ plan, status, renewsOn }: { plan: string | null; status: string | null; renewsOn: string | null }) {
  const s = ACCESS_STATE[accessState(plan, status, renewsOn)];
  return <Badge tone={s.tone}>{s.label}</Badge>;
}
/** Used-vs-limit bar. Turns amber at 80% and red at 100%. */
export function Meter({ label, used, max }: { label: string; used: number; max: number }) {
  const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
  const color = pct >= 100 ? "bg-danger" : pct >= 80 ? "bg-warning" : "bg-brand";
  return (
    <div>
      <div className="flex items-baseline justify-between text-[13px]"><span className="font-medium">{label}</span><span className="num text-muted">{used.toLocaleString("en-GB")} / {max.toLocaleString("en-GB")}</span></div>
      <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-sage" role="progressbar" aria-valuenow={used} aria-valuemin={0} aria-valuemax={max} aria-label={label}>
        <div className={`h-full ${color}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
