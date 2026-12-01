import Link from "next/link";
import { School } from "lucide-react";
import { EmptyState, PageHeader, Pagination, Section, SortTh } from "@/components/ui/Blocks";
import { activePlans, platformDirectory } from "@/dal/platform";
import { getT, requirePlatformAdmin } from "@/lib/context";
import { formatDate } from "@/lib/format";
import { SCHOOL_STATUS } from "@/lib/platform";
import { AccessBadge, SchoolStatusBadge } from "../_components/bits";

type SP = { q?: string; status?: string; sub?: string; plan?: string; sort?: string; dir?: string; page?: string };
const SUBS = [["active", "Active"], ["trial", "Trial plan"], ["past_due", "Past due"], ["cancelled", "Cancelled"], ["expiring", "Renewing in 30 days"], ["overdue", "Renewal overdue"], ["none", "No subscription"]] as const;

export default async function SchoolsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const ctx = await requirePlatformAdmin();
  const t = await getT();
  const sp = await searchParams;
  const page = Math.max(1, parseInt(sp.page ?? "1", 10) || 1);
  const sub = sp.sub === "trial" ? undefined : sp.sub;
  const [{ list, total }, plans] = await Promise.all([
    platformDirectory(ctx, { q: sp.q, status: sp.status, sub, plan: sp.sub === "trial" ? "trial" : sp.plan, sort: sp.sort, dir: sp.dir, page }),
    activePlans(ctx),
  ]);
  const params = { q: sp.q, status: sp.status, sub: sp.sub, plan: sp.plan, sort: sp.sort, dir: sp.dir };
  const filtered = !!(sp.q || sp.status || sp.sub || sp.plan);

  return (
    <>
      <PageHeader title="Schools" description="Every school on the platform. Open a school to see its plan, usage, owners and history." actions={<Link href="/platform/schools/new" className="btn btn-primary">New school</Link>} />
      <Section>
        <form method="get" className="flex flex-wrap items-end gap-2 border-b border-line p-4 text-[13px]">
          <input name="q" defaultValue={sp.q ?? ""} placeholder="Search name, address or region" aria-label="Search schools" className="input w-full sm:w-64" />
          <select name="status" defaultValue={sp.status ?? ""} aria-label="Status" className="input sm:w-48">
            <option value="">Status: all except closed</option>
            {Object.entries(SCHOOL_STATUS).map(([k, v]) => <option key={k} value={k}>Status: {v.label}</option>)}
            <option value="all">Status: everything</option>
          </select>
          <select name="sub" defaultValue={sp.sub ?? ""} aria-label="Subscription" className="input sm:w-52">
            <option value="">Subscription: any</option>
            {SUBS.map(([k, l]) => <option key={k} value={k}>Subscription: {l}</option>)}
          </select>
          <select name="plan" defaultValue={sp.plan ?? ""} aria-label="Plan" className="input sm:w-40">
            <option value="">Plan: any</option>
            {plans.map((p) => <option key={p.key} value={p.key}>Plan: {p.name}</option>)}
          </select>
          <button type="submit" className="btn btn-secondary btn-sm">Apply</button>
          {filtered && <Link href="/platform/schools" className="btn btn-ghost btn-sm">Clear</Link>}
        </form>

        {list.length === 0 ? (
          filtered
            ? <EmptyState title="No schools match these filters" description="Try a different search or clear the filters." />
            : <EmptyState title="No schools yet" description="Create the first school and its owner account to get started." action={<Link href="/platform/schools/new" className="btn btn-primary btn-sm">New school</Link>} />
        ) : (
          <div className="overflow-x-auto">
            <table className="data-table stack">
              <thead><tr>
                <SortTh label="School" field="name" sort={sp.sort} dir={sp.dir} basePath="/platform/schools" params={params} />
                <SortTh label="Students" field="students" sort={sp.sort} dir={sp.dir} basePath="/platform/schools" params={params} className="right" />
                <th>Plan</th><th>Subscription</th>
                <SortTh label="Renews" field="renewal" sort={sp.sort} dir={sp.dir} basePath="/platform/schools" params={params} />
                <th>Status</th><th><span className="sr-only">Open</span></th>
              </tr></thead>
              <tbody>
                {list.map((s) => (
                  <tr key={s.id}>
                    <td data-label="School"><Link href={`/platform/schools/${s.id}`} className="font-medium hover:text-brand">{s.name}</Link><p className="num text-[12px] text-muted">{s.slug}{s.region ? ` · ${s.region}` : ""}</p></td>
                    <td data-label="Students" className="right num">{s.students.toLocaleString("en-GB")}</td>
                    <td data-label="Plan">{s.plan_name ?? "—"}</td>
                    <td data-label="Subscription"><AccessBadge plan={s.plan_key} status={s.sub_status} renewsOn={s.renews_on} /></td>
                    <td data-label="Renews" className="num text-[13px]">{s.renews_on ? formatDate(s.renews_on, "d MMM yyyy", "en") : "—"}</td>
                    <td data-label="Status"><SchoolStatusBadge status={s.status} /></td>
                    <td data-label=""><Link href={`/platform/schools/${s.id}`} className="btn btn-secondary btn-sm">View</Link></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {total > 0 && <Pagination page={page} total={total} pageSize={20} params={params} basePath="/platform/schools" t={t} />}
      </Section>
      <p className="mt-3 flex items-center gap-1.5 text-[12px] text-muted"><School className="size-3.5" aria-hidden />Only school-level information is shown here — never student records.</p>
    </>
  );
}
