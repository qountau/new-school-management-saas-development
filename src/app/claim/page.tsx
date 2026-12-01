import { redirect } from "next/navigation";
import { getCtx } from "@/lib/context";
import { ClaimForm } from "./claim-form";

export default async function ClaimPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  const ctx = await getCtx();
  
  // If they aren't logged in, send to login but remember where they were going
  if (!ctx) {
    redirect("/login?next=/claim");
  }

  const sp = await searchParams;
  const token = sp.token ?? "";

  return (
    <main className="min-h-screen flex items-center justify-center bg-slate-50 p-6">
      <div className="w-full max-w-md rounded-2xl bg-white p-8 shadow-sm ring-1 ring-slate-200">
        <div className="mx-auto mb-6 flex size-12 items-center justify-center rounded-full bg-emerald-100">
          <svg className="size-6 text-emerald-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z" />
          </svg>
        </div>
        <h1 className="text-center text-xl font-bold text-slate-900">Link a Child</h1>
        <p className="mt-2 text-center text-sm text-slate-600">
          Enter the secure invitation code provided by your school to link your child to your account.
        </p>
        
        <div className="mt-6">
          <ClaimForm initialToken={token} />
        </div>
      </div>
    </main>
  );
}