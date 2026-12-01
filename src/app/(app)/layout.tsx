import type { ReactNode } from "react";
import { AppShell } from "@/components/shell/app-shell";
import { requireSchool, can } from "@/lib/context";
import { visibleNav } from "@/lib/nav";
import { unreadCount } from "@/dal/notifications";
import { schoolAccessState } from "@/dal/subscription";
import { SubscriptionBanner } from "@/components/shell/subscription-banner";
import { getT } from "@/lib/context";
import { logout, setLanguage, switchSchool } from "@/app/actions/session";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const ctx = await requireSchool();
  const nav = visibleNav(ctx.perms, ctx.roles).map((g) => ({
    label: g.label,
    items: g.items.map((i) => ({ href: i.href, label: i.label, icon: i.icon })),
  }));
  const active = ctx.schools.filter((s) => s.schoolStatus === "active" && s.membershipStatus === "active");
  const unread = await unreadCount(ctx);
  const billingRole = ctx.roles.includes("school_owner") || ctx.roles.includes("headmaster");
  const access = billingRole ? await schoolAccessState(ctx) : null;
  const t = await getT();
  return (
    <AppShell
      user={{ name: ctx.fullName, email: ctx.email }}
      school={{ id: ctx.school.schoolId, name: ctx.school.name }}
      schools={active.map((s) => ({ id: s.schoolId, name: s.name }))}
      nav={nav}
      lang={ctx.lang}
      canSearch={can(ctx, "students.view")}
      isPlatformAdmin={ctx.isPlatformAdmin}
      unread={unread}
      actions={{ logout, switchSchool, setLanguage }}
      hasParentView={ctx.isParent} // NEW
    >
      {access && <SubscriptionBanner access={access} t={t} />}
      {children}
    </AppShell>
  );
}