import { requireSchool } from "@/lib/context";
import { rows, withUser } from "@/lib/db";

export default async function DebugPage() {
  const ctx = await requireSchool();
  
  const requests = await withUser(ctx.userId, (db) => 
    rows(db, "select id, full_name, status, school_id from public.staff_registration_requests")
  );

  return (
    <div className="p-8 space-y-4">
      <h1 className="text-2xl font-bold">Server Context X-Ray</h1>
      <pre className="bg-gray-100 p-4 rounded text-sm">
        {JSON.stringify({
          schoolId: ctx.schoolId,
          roles: ctx.roles,
          perms: Array.from(ctx.perms), // Convert Set to Array for display
          hasUsersManage: ctx.perms.has("users.manage"),
          rawRequestsFound: requests
        }, null, 2)}
      </pre>
    </div>
  );
}