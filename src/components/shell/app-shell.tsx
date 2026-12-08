"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  BookOpen, Bell, CalendarCheck, ChevronDown, ChevronsLeft, ChevronsRight, CreditCard, ClipboardList, FileText, Files, FolderOpen, GraduationCap, Landmark,
  LayoutDashboard, Languages, LifeBuoy, LogOut, Megaphone, Menu, MessageSquare, Receipt, ScrollText, Search, Settings, ShieldCheck, Tag, UserCog, Users, Wallet, X, BarChart3, School, Check, User, KeyRound } from "lucide-react";
import type { IconName } from "@/lib/nav";
import { hasKey, LANG_LABEL, LANGS, type Key, type Lang } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";
import { Dropdown } from "@/components/ui/Dropdown";
import { Avatar } from "@/components/ui/Blocks";
import { Wordmark } from "./logo";

const ICONS: Record<IconName, typeof Users> = {
  dashboard: LayoutDashboard, students: GraduationCap, academics: BookOpen, attendance: CalendarCheck, finance: Wallet,
  invoices: FileText, payments: CreditCard, balances: Landmark, expenses: Receipt, fees: Tag, staff: Users, reports: BarChart3,
  settings: Settings, members: UserCog, audit: ScrollText, platform: ShieldCheck,
  exams: ClipboardList, announcements: Megaphone, messages: MessageSquare, timetable: CalendarCheck,
  files: FolderOpen, support: LifeBuoy, subscription: Files,
};

export type ShellNav = { label: Key; items: { href: string; label: Key; icon: IconName }[] }[];
export type ShellActions = {
  logout: () => Promise<void>;
  switchSchool: (fd: FormData) => Promise<void>;
  setLanguage: (fd: FormData) => Promise<void>;
};
type Props = {
  user: { name: string; email: string };
  school: { id: string; name: string } | null;
  schools: { id: string; name: string }[];
  nav: ShellNav;
  lang: Lang;
  canSearch: boolean;
  isPlatformAdmin: boolean;
  unread: number;
  actions: ShellActions;
  hasParentView?: boolean; // NEW
  children: ReactNode;
};

function useActive() {
  const path = usePathname();
  return useCallback(
    (href: string) => (href === "/dashboard" ? path === href : path === href || (path.startsWith(href + "/") && !(href === "/finance" || href === "/settings"))),
    [path],
  );
}

function NavList({ nav, collapsed, onNavigate }: { nav: ShellNav; collapsed: boolean; onNavigate?: () => void }) {
  const t = useT();
  const isActive = useActive();
  return (
    <nav aria-label={t("nav.main")} className="flex-1 overflow-y-auto px-3 pb-3">
      {nav.map((g) => (
        <div key={g.label} className="mt-4 first:mt-1">
          <p className={`collapsible-label px-3 pb-1.5 text-[11.5px] font-medium uppercase tracking-[0.06em] text-[#8a9592] ${collapsed ? "h-0 opacity-0" : "h-auto opacity-100"}`}>{t(g.label)}</p>
          <ul className="space-y-0.5">
            {g.items.map((i) => {
              const Icon = ICONS[i.icon];
              return (
                <li key={i.href}>
                  <Link href={i.href} onClick={onNavigate} className="nav-link" aria-current={isActive(i.href) ? "page" : undefined} title={collapsed ? t(i.label) : undefined}>
                    <Icon className="size-[18px] shrink-0" aria-hidden />
                    <span className={`collapsible-label ${collapsed ? "w-0 opacity-0" : "w-auto opacity-100"}`}>{t(i.label)}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

function SchoolSwitcher({ school, schools, collapsed, actions }: Pick<Props, "school" | "schools" | "actions"> & { collapsed: boolean }) {
  const t = useT();
  if (!school) return null;
  return (
    <div className="px-3 pb-2">
      <Dropdown
        label={t("shell.switchSchool")} align="left" width="w-64" triggerClassName="flex w-full items-center gap-2.5 rounded-[10px] border border-line bg-canvas px-2.5 py-2 text-left hover:border-[#c9d3cd]"
        trigger={
          <>
            <span className="grid size-7 shrink-0 place-items-center rounded-md bg-sage text-brand"><School className="size-4" aria-hidden /></span>
            <span className={`collapsible-label min-w-0 flex-1 ${collapsed ? "w-0 opacity-0" : "opacity-100"}`}>
              <span className="block truncate text-[13px] font-semibold leading-tight">{school.name}</span>
              <span className="block text-[11.5px] text-muted">{t("shell.currentSchool")}</span>
            </span>
            {!collapsed && <ChevronDown className="size-4 shrink-0 text-muted" aria-hidden />}
          </>
        }
      >
        <p className="px-2.5 py-1.5 text-[11.5px] font-medium uppercase tracking-[0.06em] text-muted">{t("shell.yourSchools")}</p>
        {schools.map((s) => (
          <form key={s.id} action={actions.switchSchool}>
            <input type="hidden" name="school_id" value={s.id} />
            <button type="submit" role="menuitem" className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-[13.5px] hover:bg-sage">
              <span className="truncate">{s.name}</span>
              {s.id === school.id && <Check className="size-4 text-brand" aria-hidden />}
            </button>
          </form>
        ))}
      </Dropdown>
    </div>
  );
}

function SidebarBody({ props, collapsed, onNavigate }: { props: Props; collapsed: boolean; onNavigate?: () => void }) {
  const t = useT();
  return (
    <>
      <div className="flex h-16 shrink-0 items-center px-5"><Link href="/dashboard" aria-label="Home"><Wordmark collapsed={collapsed} /></Link></div>
      <SchoolSwitcher school={props.school} schools={props.schools} collapsed={collapsed} actions={props.actions} />
      <NavList nav={props.nav} collapsed={collapsed} onNavigate={onNavigate} />
      {props.isPlatformAdmin && (
        <div className="px-3 pb-2">
          <Link href="/platform" onClick={onNavigate} className="nav-link" title={collapsed ? t("nav.platform") : undefined}>
            <ShieldCheck className="size-[18px] shrink-0" aria-hidden />
            <span className={`collapsible-label ${collapsed ? "w-0 opacity-0" : "w-auto opacity-100"}`}>{t("nav.platform")}</span>
          </Link>
        </div>
      )}
      <div className="flex items-center gap-2.5 border-t border-line p-3">
        <Avatar name={props.user.name || props.user.email} size={34} />
        <div className={`collapsible-label min-w-0 flex-1 ${collapsed ? "w-0 opacity-0" : "opacity-100"}`}>
          <p className="truncate text-[13px] font-semibold leading-tight">{props.user.name || props.user.email}</p>
          <p className="truncate text-[11.5px] text-muted">{props.user.email}</p>
        </div>
        {!collapsed && (
          <form action={props.actions.logout}>
            <button type="submit" className="btn btn-ghost btn-icon" aria-label={t("auth.signOut")} title={t("auth.signOut")}><LogOut className="size-[18px]" aria-hidden /></button>
          </form>
        )}
      </div>
    </>
  );
}

function Breadcrumbs() {
  const path = usePathname();
  const t = useT();
  const segs = path.split("/").filter(Boolean);
  if (segs.length <= 1) return <p className="truncate text-[14px] font-semibold">{segs[0] && hasKey(`crumb.${segs[0]}`) ? t(`crumb.${segs[0]}` as Key) : ""}</p>;
  return (
    <nav aria-label="Breadcrumb" className="min-w-0">
      <ol className="flex items-center gap-1.5 text-[13.5px] text-muted">
        {segs.map((s, i) => {
          const key = `crumb.${s}`;
          const label = hasKey(key) ? t(key) : /^[0-9a-f-]{36}$/.test(s) ? t("crumb.details") : s;
          const href = "/" + segs.slice(0, i + 1).join("/");
          const last = i === segs.length - 1;
          return (
            <li key={href} className={`flex items-center gap-1.5 ${last ? "min-w-0 font-semibold text-ink" : "hidden sm:flex"}`}>
              {i > 0 && <span aria-hidden className="hidden text-line sm:inline">/</span>}
              {last ? <span aria-current="page" className="truncate">{label}</span> : <Link href={href} className="hover:text-ink">{label}</Link>}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export function AppShell(props: Props) {
  const t = useT();
  const path = usePathname();
  const router = useRouter();
  const isActive = useActive();
  const [collapsed, setCollapsed] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [isParentView, setIsParentView] = useState(false);

  /* eslint-disable react-hooks/set-state-in-effect -- reads browser-only state (localStorage, cookie, route) after mount to avoid hydration mismatches */
  useEffect(() => {
    setCollapsed(localStorage.getItem("sidebar") === "collapsed");
    // Check if the view_mode cookie is set to parent
    setIsParentView(document.cookie.includes("view_mode=parent"));
  }, []);
  
  useEffect(() => setDrawer(false), [path]);
  /* eslint-enable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setDrawer(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [drawer]);

  const toggle = () => {
    setCollapsed((c) => {
      localStorage.setItem("sidebar", c ? "open" : "collapsed");
      return !c;
    });
  };

  const toggleView = () => {
    if (isParentView) {
      document.cookie = "view_mode=staff; path=/; max-age=31536000";
    } else {
      document.cookie = "view_mode=parent; path=/; max-age=31536000";
    }
    router.push("/dashboard");
    router.refresh();
  };

  const flat = props.nav.flatMap((g) => g.items);
  const bottom = flat.slice(0, 4);

  const searchConfig = {
    "/students": { placeholder: "Search students...", action: "/students" },
    "/staff": { placeholder: "Search staff...", action: "/staff" },
    "/finance/invoices": { placeholder: "Search invoices...", action: "/finance/invoices" },
    "/finance/payments": { placeholder: "Search payments...", action: "/finance/payments" },
    "/finance/balances": { placeholder: "Search balances...", action: "/finance/balances" },
  }[path] || { placeholder: "Search...", action: "/dashboard" };

  return (
    <div className="flex min-h-dvh">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[70] focus:rounded-md focus:bg-surface focus:px-3 focus:py-2">{t("shell.skip")}</a>

      <aside className={`sidebar no-print sticky top-0 hidden h-dvh shrink-0 flex-col border-r border-line bg-surface lg:flex ${collapsed ? "w-[72px]" : "w-[248px]"}`}>
        <SidebarBody props={props} collapsed={collapsed} />
        <button type="button" onClick={toggle} className="absolute -right-3 top-[22px] grid size-6 place-items-center rounded-full border border-line bg-surface text-muted shadow-sm hover:text-ink" aria-label={collapsed ? t("shell.expand") : t("shell.collapse")}>
          {collapsed ? <ChevronsRight className="size-3.5" aria-hidden /> : <ChevronsLeft className="size-3.5" aria-hidden />}
        </button>
      </aside>

      {drawer && (
        <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label={t("nav.main")}>
          <div className="absolute inset-0 bg-ink/40" style={{ animation: "fade 180ms ease-out both" }} onClick={() => setDrawer(false)} />
          <div className="drawer-enter absolute inset-y-0 left-0 flex w-[280px] max-w-[85vw] flex-col bg-surface shadow-[var(--shadow-overlay)]">
            <button type="button" onClick={() => setDrawer(false)} className="btn btn-ghost btn-icon absolute right-2 top-3" aria-label={t("common.close")}><X className="size-5" aria-hidden /></button>
            <SidebarBody props={props} collapsed={false} onNavigate={() => setDrawer(false)} />
          </div>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="no-print sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-line bg-canvas/90 px-4 backdrop-blur sm:h-16 sm:px-6">
          <button type="button" onClick={() => setDrawer(true)} className="btn btn-ghost btn-icon -ml-2 lg:hidden" aria-label={t("shell.openMenu")}><Menu className="size-5" aria-hidden /></button>
          <div className="min-w-0 flex-1"><Breadcrumbs /></div>
          
          {props.canSearch && (
            <form action={searchConfig.action} method="get" role="search" className="hidden md:block">
              <label className="sr-only" htmlFor="global-search">{searchConfig.placeholder}</label>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted" aria-hidden />
                <input id="global-search" name="q" type="search" placeholder={searchConfig.placeholder} className="input h-9 w-56 pl-8 lg:w-64" />
              </div>
            </form>
          )}

          <Dropdown label={t("shell.language")} triggerClassName="btn btn-ghost btn-icon" width="w-44" trigger={<Languages className="size-[18px]" aria-hidden />}>
            {LANGS.map((l) => (
              <form key={l} action={props.actions.setLanguage}>
                <input type="hidden" name="lang" value={l} />
                <button type="submit" role="menuitem" className="flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left text-[13.5px] hover:bg-sage">
                  {LANG_LABEL[l]} {l === props.lang && <Check className="size-4 text-brand" aria-hidden />}
                </button>
              </form>
            ))}
          </Dropdown>
          <Link href="/notifications" className="btn btn-ghost btn-icon relative" aria-label={t("ntf.title")}>
            <Bell className="size-[18px]" aria-hidden />
            {props.unread > 0 && (
              <span className="num absolute -right-0.5 -top-0.5 grid min-w-[18px] place-items-center rounded-full bg-danger px-1 text-[10.5px] font-semibold leading-[16px] text-white">
                {props.unread > 99 ? "99+" : props.unread}
              </span>
            )}
          </Link>
          <Dropdown label={t("shell.account")} triggerClassName="rounded-full focus-visible:outline-offset-2" width="w-64" trigger={<Avatar name={props.user.name || props.user.email} size={34} />}>
            <div className="border-b border-line px-2.5 pb-2.5 pt-1.5">
              <p className="truncate text-[13.5px] font-semibold">{props.user.name || "—"}</p>
              <p className="truncate text-[12px] text-muted">{props.user.email}</p>
            </div>
            
            {/* 🟢 NEW: Switch View Button */}
            {props.hasParentView && (
              <button onClick={toggleView} type="button" role="menuitem" className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[13.5px] hover:bg-sage">
                <User className="size-4" aria-hidden />
                {isParentView ? "Switch to Staff View" : "Switch to Parent View"}
              </button>
            )}

            {/* Every signed-in account can change its own password (Section 3). */}
            <Link href="/account/password" role="menuitem" className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[13.5px] hover:bg-sage">
              <KeyRound className="size-4" aria-hidden />{t("auth.changePassword")}
            </Link>

            <form action={props.actions.logout} className="pt-1 border-t border-line mt-1">
              <button type="submit" role="menuitem" className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[13.5px] hover:bg-sage"><LogOut className="size-4" aria-hidden />{t("auth.signOut")}</button>
            </form>
          </Dropdown>
        </header>

        <main id="main" className="mx-auto w-full max-w-[1440px] flex-1 px-4 pb-28 pt-6 sm:px-6 lg:pb-10 lg:pt-8">{props.children}</main>
      </div>

      <nav aria-label={t("nav.main")} className="fixed inset-x-0 bottom-0 z-40 grid border-t border-line bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur lg:hidden" style={{ gridTemplateColumns: `repeat(${bottom.length + 1}, minmax(0, 1fr))` }}>
        {bottom.map((i) => {
          const Icon = ICONS[i.icon];
          const active = isActive(i.href);
          return (
            <Link key={i.href} href={i.href} aria-current={active ? "page" : undefined} className={`flex flex-col items-center gap-0.5 px-1 py-2 text-[11px] font-medium transition-colors duration-150 ${active ? "text-brand" : "text-muted"}`}>
              <Icon className="size-5" aria-hidden />
              <span className="max-w-full truncate">{t(i.label)}</span>
            </Link>
          );
        })}
        <button type="button" onClick={() => setDrawer(true)} className="flex flex-col items-center gap-0.5 px-1 py-2 text-[11px] font-medium text-muted">
          <Menu className="size-5" aria-hidden />
          {t("shell.more")}
        </button>
      </nav>
    </div>
  );
}