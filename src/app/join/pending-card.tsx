import { LogOut } from "lucide-react";
import { logout } from "@/app/actions/session";

export function PendingCard({
  request,
}: {
  request: { school_name: string; requested_role: string; created_at: Date };
}) {
  return (
    <main className="min-h-screen flex items-center justify-center p-6 bg-neutral-50">
      <div className="w-full max-w-md rounded-lg border border-amber-300 bg-amber-50 p-6 shadow-sm">
        <h1 className="text-lg font-semibold text-amber-900">Request pending review</h1>
        
        <p className="mt-2 text-sm text-amber-800">
          You have asked to join <strong>{request.school_name}</strong> as{" "}
          <strong className="capitalize">{request.requested_role.replace(/_/g, " ")}</strong>.
        </p>
        
        <p className="mt-2 text-sm text-amber-800">
          The school owner must approve this before you get access. You can
          close this page — you&apos;ll see the school automatically once approved.
        </p>
        
        <p className="mt-4 text-xs text-amber-700">
          Submitted {new Date(request.created_at).toLocaleString()}.
        </p>

        {/* NEW: Logout button so you can switch to the Owner account */}
        <div className="mt-6 border-t border-amber-200 pt-4">
          <p className="text-xs text-amber-700 mb-2">Are you the School Owner testing this?</p>
          <form action={logout}>
            <button className="flex w-full items-center justify-center gap-2 rounded-md bg-amber-800 px-4 py-2 text-sm font-medium text-white hover:bg-amber-900">
              <LogOut className="size-4" />
              Log out & switch account
            </button>
          </form>
        </div>
      </div>
    </main>
  );
}