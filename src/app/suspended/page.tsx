import { redirect } from "next/navigation";
import { PauseCircle } from "lucide-react";
import { StatusBadge } from "@/components/ui/Badge";
import { logout } from "@/app/actions/session";
import { getT, requireUser } from "@/lib/context";

export default async function SuspendedPage() {
  const ctx = await requireUser();
  const t = await getT();
  if (ctx.school) redirect("/dashboard");
  
  return (
    <main className="grid min-h-dvh place-items-center px-6">
      <div className="page-enter w-full max-w-md text-center">
        <span className="mx-auto mb-4 grid size-12 place-items-center rounded-full bg-warning-soft text-warning"><PauseCircle className="size-6" aria-hidden /></span>
        <h1 className="text-[24px]">{t("sus.title")}</h1>
        <p className="mt-2 text-muted">{t("sus.text")}</p>
        <ul className="panel mt-6 divide-y divide-line/70 text-left">
          {ctx.schools.map((s) => (
            <li key={s.schoolId} className="flex items-center justify-between gap-3 px-4 py-3"><span className="text-[14px] font-medium">{s.name}</span><StatusBadge status={s.schoolStatus !== "active" ? s.schoolStatus : s.membershipStatus} t={t} /></li>))}
        </ul>
        <div className="mt-6 flex justify-center gap-2">
          <form action={logout}><button className="btn btn-ghost" type="submit">{t("auth.signOut")}</button></form>
        </div>
      </div>
    </main>
  );
}