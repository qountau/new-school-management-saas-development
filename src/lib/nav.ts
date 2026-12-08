import { onlinePaymentsEnabled } from "@/lib/flags";
import type { Key } from "@/lib/i18n";

export type IconName =
  | "dashboard" | "students" | "academics" | "attendance" | "finance" | "invoices" | "payments" | "balances"
  | "expenses" | "fees" | "staff" | "reports" | "settings" | "members" | "audit" | "platform"
  | "exams" | "announcements" | "messages" | "timetable" | "files" | "support" | "subscription";

export type NavItem = { href: string; label: Key; icon: IconName; perm?: string[]; role?: string[] };
export type NavGroup = { label: Key; items: NavItem[] };

/** Visibility rule: an item shows when the user holds ANY listed permission or ANY listed role. */
export const NAV: NavGroup[] = [
  { label: "nav.overview", items: [{ href: "/dashboard", label: "nav.dashboard", icon: "dashboard", perm: ["*"] }] },
  {
    label: "nav.students",
    items: [
      { href: "/students", label: "nav.students", icon: "students", perm: ["students.view"] },
      { href: "/my-children", label: "nav.myChildren", icon: "students", role: ["parent", "student"] },
    ],
  },
  { label: "nav.academics", items: [
    { href: "/academics", label: "nav.academics", icon: "academics", perm: ["academics.view"] },
    { href: "/timetable", label: "nav.timetable", icon: "timetable", perm: ["academics.view"] },
    // Only the grading remit sees this, which is what keeps it out of a teacher's nav.
    { href: "/settings/academics/grading", label: "nav.gradingScale" as Key, icon: "academics", perm: ["academics.manage_grading"] },
  ] },
  { label: "nav.attendance", items: [{ href: "/attendance", label: "nav.attendance", icon: "attendance", perm: ["attendance.view", "attendance.record"] }] },
  {
    label: "nav.finance",
    items: [
      { href: "/finance", label: "nav.financeOverview", icon: "finance", perm: ["finance.view"] },
      { href: "/finance/fees", label: "nav.fees", icon: "fees", perm: ["finance.view", "finance.manage_fees"] },
      { href: "/finance/invoices", label: "nav.invoices", icon: "invoices", perm: ["finance.view"] },
      { href: "/finance/installments", label: "nav.installments" as Key, icon: "invoices", perm: ["finance.view"] },
      { href: "/finance/payments", label: "nav.payments", icon: "payments", perm: ["finance.view", "finance.record_payment"] },
      { href: "/finance/payments/online", label: "nav.onlinePayments" as Key, icon: "payments", perm: ["finance.record_payment"] },
      { href: "/finance/balances", label: "nav.balances", icon: "balances", perm: ["finance.view"] },
      { href: "/finance/expenses", label: "nav.expenses", icon: "expenses", perm: ["finance.view", "finance.manage_expenses"] },
    ],
  },
  { label: "nav.examinations", items: [{ href: "/exams", label: "nav.exams", icon: "exams", perm: ["results.view", "results.enter_marks"] }] },
  {
    label: "nav.communication",
    items: [
      { href: "/announcements", label: "nav.announcements", icon: "announcements", perm: ["*"] },
      { href: "/messages", label: "nav.messages", icon: "messages", perm: ["messages.send"] },
    ],
  },
  { label: "nav.staff", items: [{ href: "/staff", label: "nav.staff", icon: "staff", perm: ["staff.view"] }] },
  { label: "nav.documents", items: [
    { href: "/files", label: "nav.files", icon: "files", perm: ["documents.view", "documents.manage"] },
  ] },
  { label: "nav.reports", items: [{ href: "/reports", label: "nav.reports", icon: "reports", perm: ["reports.view"] }] },
  {
    label: "nav.administration",
    items: [
      { href: "/subscription", label: "nav.subscription", icon: "subscription", perm: ["*"] },
      { href: "/support", label: "nav.support", icon: "support", perm: ["*"] },
      { href: "/settings", label: "nav.settings", icon: "settings", perm: ["settings.manage"] },
      { href: "/settings/staff-requests", label: "nav.staffRequests", icon: "members", perm: ["members.manage"] },

      { href: "/settings/members", label: "nav.members", icon: "members", perm: ["members.manage", "roles.manage"] },
      { href: "/audit", label: "nav.audit", icon: "audit", perm: ["audit.view"] },
    ],
  },
];

export function visibleNav(perms: ReadonlySet<string>, roles: readonly string[]): NavGroup[] {
  const seen = new Set<string>();
  return NAV.map((g) => ({
    label: g.label,
    items: g.items.filter((i) => {
      const ok = (i.perm?.some((p) => p === "*" || perms.has(p)) ?? false) || (i.role?.some((r) => roles.includes(r)) ?? false);
      if (!ok || seen.has(i.href)) return false;
      if (i.href === "/finance/payments/online" && !onlinePaymentsEnabled()) return false;
      seen.add(i.href);
      return true;
    }),
  })).filter((g) => g.items.length > 0);
}