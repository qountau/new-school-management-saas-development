import { requireSchool } from "@/lib/context";
import { rows, withUser } from "@/lib/db";
import { StaffRequestActions } from "./request-actions";
import { PageHeader } from "@/components/ui/Blocks";

export const dynamic = "force-dynamic";

export default async function StaffRequestsPage() {
  // Just require a valid session and active school, NO specific permission check here
  const ctx = await requireSchool();

  const pending = await withUser(ctx.userId, async (db) => {
    return rows<{ id: string; full_name: string; email: string; requested_role: string; created_at: Date }>(
      db,
      `select id, full_name, email, requested_role, created_at
         from public.staff_registration_requests
        where school_id = $1 and status = 'pending'
        order by created_at asc`,
      [ctx.schoolId]
    );
  });

  return (
    <div className="space-y-6">
      <PageHeader title="Staff Join Requests" description="Approve or reject staff members who used your invite code." />
      
      {pending.length === 0 ? (
        <div className="panel p-6 text-center text-muted">No pending requests right now.</div>
      ) : (
        <ul className="divide-y divide-line rounded-lg border border-line bg-surface">
          {pending.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-4 p-5">
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-ink">{r.full_name}</p>
                <p className="text-sm text-muted">{r.email}</p>
                <p className="mt-1 text-xs text-muted">
                  Requested Role: <span className="font-medium text-brand uppercase">{r.requested_role}</span>
                </p>
              </div>
              <StaffRequestActions requestId={r.id} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}