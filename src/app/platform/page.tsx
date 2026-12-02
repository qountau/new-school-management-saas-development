import Link from "next/link";
import { AlertTriangle, CheckCircle2, Plus } from "lucide-react";
import { EmptyState, Metric, PageHeader, Section } from "@/components/ui/Blocks";
import { platformAudit, platformOverview } from "@/dal/platform";
import { requirePlatformAdmin } from "@/lib/context";
import { formatDateTime, formatMoney, formatNumber } from "@/lib/format";
import { auditLabel } from "@/lib/platform";

export default async function PlatformOverviewPage() {
  const ctx = await requirePlatformAdmin();
  const [o, audit] = await Promise.all([platformOverview(ctx), platformAudit(ctx, { page: 1, size: 6 })]);
  const n = (v: number) => formatNumber(v, "en");

  const attention = [
    { n: o.schools_pending, label: "Schools waiting for approval", href: "/platform/schools?status=pending" },
    { n: o.subs_overdue + o.subs_past_due, label: "Subscriptions overdue or past due", href: "/platform/schools?sub=overdue" },
    { n: o.subs_expiring_30d, label: "Subscriptions renewing in 30 days", href: "/platform/schools?sub=expiring" },
    { n: o.subs_none, label: "Schools with no subscription", href: "/platform/schools?sub=none" },
    { n: o.schools_no_owner, label: "Active schools with no owner", href: "/platform/schools" },
    { n: o.schools_suspended, label: "Suspended schools", href: "/platform/schools?status=suspended" },
    { n: o.tickets_high, label: "High-priority open support tickets", href: "/platform/schools" },
  ].filter((a) => a.n > 0);

  return (
    <>
      <PageHeader title="Platform overview" description="Schools, subscriptions and activity across ShuleDesk. Figures exclude closed schools and never include student-level data."
        actions={<><Link href="/platform/unmatched-payments" className="btn btn-secondary">Payment review</Link><Link href="/platform/schools/new" className="btn btn-primary"><Plus className="size-4" aria-hidden />New school</Link></>} />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Metric index={0} label="Schools" value={n(o.schools_live)} sub={`${n(o.schools_active)} active · ${n(o.new_30d)} new in 30 days`} />
        <Metric index={1} label="Enrolled students" value={n(o.students)} sub={`${n(o.members)} active members`} />
        <Metric index={2} label="Plan fees collected (30 days)" value={formatMoney(o.collected_30d, "TZS", "en")} sub="Recorded payments" tone="success" />
        <Metric index={3} label="Expected monthly revenue" value={formatMoney(o.mrr, "TZS", "en")} sub={`Plan prices of ${n(o.subs_active)} active subscriptions`} />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Section title="Needs attention" description="Only things the system actually checks." className="lg:col-span-2">
          {attention.length === 0 ? (
            <div className="flex items-center gap-3 px-5 py-8 text-[14px] text-muted"><CheckCircle2 className="size-5 text-success" aria-hidden />Nothing needs attention right now.</div>
          ) : (
            <ul className="divide-y divide-line">
              {attention.map((a) => (
                <li key={a.label}>
                  <Link href={a.href} className="flex items-center justify-between gap-4 px-5 py-3 hover:bg-canvas">
                    <span className="flex items-center gap-2.5 text-[14px]"><AlertTriangle className="size-4 text-warning" aria-hidden />{a.label}</span>
                    <span className="num text-[16px] font-semibold">{a.n}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Section>

        <Section title="Schools by plan">
          {o.plans.every((p) => p.schools === 0) ? <EmptyState title="No active subscriptions yet" /> : (
            <ul className="divide-y divide-line">
              {o.plans.map((p) => <li key={p.key} className="flex items-center justify-between px-5 py-3 text-[14px]"><span>{p.name}</span><span className="num font-medium">{p.schools}</span></li>)}
            </ul>
          )}
        </Section>
      </div>

      <Section className="mt-6" title="Recent admin actions" actions={<Link href="/platform/audit" className="text-[13px] font-medium text-brand">View all</Link>}>
        {audit.list.length === 0 ? <EmptyState title="No admin actions yet" description="Creating schools, status changes and plan payments appear here." /> : (
          <ul className="divide-y divide-line text-[13.5px]">
            {audit.list.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 px-5 py-3">
                <span><span className="font-medium">{auditLabel(a.action)}</span>{a.school_name && <> · <Link className="text-brand hover:underline" href={`/platform/schools/${a.school_id}`}>{a.school_name}</Link></>}</span>
                <span className="text-muted">{a.actor_name ?? "System"} · {formatDateTime(a.created_at, "d MMM yyyy HH:mm", "en")}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}
