import { redirect } from "next/navigation";
import { getCtx } from "@/lib/context";
import { one, withUser } from "@/lib/db";
import { JoinForm } from "./join-form";
import { PendingCard } from "./pending-card";

export const dynamic = "force-dynamic";

export default async function JoinPage({
  searchParams,
}: {
  searchParams: Promise<{ code?: string }>;
}) {
  const ctx = await getCtx();
  if (!ctx) redirect("/login");

  // If they ALREADY have a school, send them to the dashboard immediately!
  if (ctx.schools.length > 0) {
    redirect("/dashboard");
  }

  const sp = await searchParams;
  const initialCode = (sp.code ?? "").trim().toUpperCase();

  const pending = await withUser(ctx.userId, (db) =>
    one<{ school_name: string; requested_role: string; created_at: Date }>(
      db,
      `select s.name as school_name, r.requested_role, r.created_at
         from public.staff_registration_requests r
         join public.schools s on s.id = r.school_id
        where r.user_id = $1 and r.status = 'pending'
        order by r.created_at desc limit 1`,
      [ctx.userId]
    )
  );

  if (pending) return <PendingCard request={pending} />;

  return (
    <main className="min-h-screen flex items-center justify-center p-6 bg-neutral-50">
      <div className="w-full max-w-md rounded-lg border border-neutral-200 bg-white p-6 shadow-sm">
        <h1 className="text-xl font-semibold">Join a school</h1>
        <p className="mt-1 text-sm text-neutral-600">
          Enter the invite code your school owner sent you.
        </p>
        <div className="mt-6">
          <JoinForm
            initialCode={initialCode}
            defaultName={ctx.fullName}
            defaultPhone={ctx.phone ?? ""}
          />
        </div>
      </div>
    </main>
  );
}