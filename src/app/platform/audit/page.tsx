import Link from "next/link";
import { EmptyState, PageHeader, Pagination, Section } from "@/components/ui/Blocks";
import { platformAudit } from "@/dal/platform";
import { getT, requirePlatformAdmin } from "@/lib/context";
import { formatDateTime } from "@/lib/format";
import { auditLabel } from "@/lib/platform";

export default async function AuditPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const ctx = await requirePlatformAdmin();
  const t = await getT();
  const page = Math.max(1, parseInt((await searchParams).page ?? "1", 10) || 1);
  const { list, total } = await platformAudit(ctx, { page });
  return (
    <>
      <PageHeader title="Audit log" description="Everything done from this console: who did it, to which school, and why." />
      <Section>
        {list.length === 0 ? <EmptyState title="Nothing recorded yet" /> : (
          <div className="overflow-x-auto">
            <table className="data-table stack">
              <thead><tr><th>When</th><th>Action</th><th>School</th><th>By</th><th>Details</th></tr></thead>
              <tbody>
                {list.map((a) => {
                  const m = a.metadata as Record<string, string | undefined>;
                  const detail = [m.from && m.to ? `${m.from} → ${m.to}` : null, m.plan ? `plan ${m.plan}` : null, m.amount ? `TZS ${m.amount}` : null, m.reason ?? null].filter(Boolean).join(" · ");
                  return (
                    <tr key={a.id}>
                      <td data-label="When" className="num whitespace-nowrap text-[13px]">{formatDateTime(a.created_at, "d MMM yyyy HH:mm", "en")}</td>
                      <td data-label="Action" className="font-medium">{auditLabel(a.action)}</td>
                      <td data-label="School">{a.school_id ? <Link className="text-brand hover:underline" href={`/platform/schools/${a.school_id}`}>{a.school_name ?? "School"}</Link> : "—"}</td>
                      <td data-label="By">{a.actor_name ?? "System"}</td>
                      <td data-label="Details" className="text-[13px] text-muted">{detail || "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {total > 0 && <Pagination page={page} total={total} pageSize={20} params={{}} basePath="/platform/audit" t={t} />}
      </Section>
    </>
  );
}
