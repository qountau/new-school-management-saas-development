import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getAuthAssurance, getSessionUserId, getUserEmail } from "@/lib/auth";
import { one, rows, withUser } from "@/lib/db";
import { isLang, makeT, type Lang } from "@/lib/i18n";

export type SchoolRef = {
  schoolId: string;
  name: string;
  slug: string;
  schoolType: "primary" | "secondary" | "combined";
  schoolStatus: string;
  membershipStatus: string;
};
export type Settings = {
  defaultLanguage: Lang;
  dateFormat: string;
  currency: string;
  timezone: string;
  studentPortalEnabled: boolean;
};
export type Ctx = {
  userId: string;
  email: string;
  fullName: string;
  phone: string | null;
  lang: Lang;
  schools: SchoolRef[];
  school: SchoolRef | null;
  perms: ReadonlySet<string>;
  roles: readonly string[];
  settings: Settings | null;
  isPlatformAdmin: boolean;
  isParent: boolean;       // NEW
  viewAsParent: boolean;   // NEW
};
/** Context for a request that is bound to one active school. */
export type SchoolCtx = Ctx & { school: SchoolRef; settings: Settings; schoolId: string };

export function can(ctx: Pick<Ctx, "perms">, perm: string | readonly string[]): boolean {
  return typeof perm === "string" ? ctx.perms.has(perm) : perm.some((p) => ctx.perms.has(p));
}

export const getCtx = cache(async (): Promise<Ctx | null> => {
  const userId = await getSessionUserId();
  if (!userId) return null;
  
  const jar = await cookies();
  const hint = jar.get("school_hint")?.value;
  const langCookie = jar.get("lang")?.value;
  const viewMode = jar.get("view_mode")?.value; // NEW: Check for view mode cookie
  const email = (await getUserEmail(userId)) ?? "";

  const built = await withUser(userId, async (db) => {
    const profile = await one<{ full_name: string; phone: string | null; preferred_language: string }>(
      db, "select full_name, phone, preferred_language from public.profiles where id = $1", [userId]);
    const schools = (await rows<{
      school_id: string; name: string; slug: string; school_type: SchoolRef["schoolType"];
      school_status: string; membership_status: string;
    }>(db, "select school_id, name, slug, school_type, school_status, membership_status from public.my_schools()")).map(
      (s): SchoolRef => ({
        schoolId: s.school_id, name: s.name, slug: s.slug, schoolType: s.school_type,
        schoolStatus: s.school_status, membershipStatus: s.membership_status,
      }));
    const platform = await one<{ v: boolean }>(db, "select public.is_platform_admin() as v");
    const usable = schools.filter((s) => s.schoolStatus === "active" && s.membershipStatus === "active");
    const school = usable.find((s) => s.schoolId === hint) ?? usable[0] ?? null;
    
    let perms: string[] = [];
    let roles: string[] = [];
    let settings: Settings | null = null;
    let isParent = false; // NEW
    
    if (school) {
      // 1. CHECK SUBSCRIPTION STATUS
      await db.query("select public.check_school_subscription($1)", [school.schoolId]);

      // 2. CHECK IF USER IS A PARENT
      const isParentRes = await one<{ v: boolean }>(
        db, 
        "select exists(select 1 from public.guardians where school_id = $1 and email = $2) as v", 
        [school.schoolId, email]
      );
      isParent = isParentRes?.v ?? false;

      // 3. LOAD PERMISSIONS & ROLES
      const roleRes = await rows<{ key: string }>(db, `
        SELECT r.key
        FROM public.school_memberships m
        JOIN public.membership_roles mr ON mr.membership_id = m.id
        JOIN public.roles r ON r.id = mr.role_id
        WHERE m.user_id = $1 AND m.school_id = $2 AND m.status = 'active'
      `, [userId, school.schoolId]);
      roles = roleRes.map(r => r.key);

      const permRes = await rows<{ key: string }>(db, `
        SELECT DISTINCT p.key
        FROM public.school_memberships m
        JOIN public.membership_roles mr ON mr.membership_id = m.id
        JOIN public.role_permissions rp ON rp.role_id = mr.role_id
        JOIN public.permissions p ON p.id = rp.permission_id
        WHERE m.user_id = $1 AND m.school_id = $2 AND m.status = 'active'
      `, [userId, school.schoolId]);
      perms = permRes.map(p => p.key);
      
      // 4. LOAD SETTINGS
      const s = await one<{ default_language: Lang; date_format: string; currency: string; timezone: string; student_portal_enabled: boolean }>(
        db, "select default_language, date_format, currency, timezone, student_portal_enabled from public.school_settings where school_id = $1",
        [school.schoolId]);
      if (s) settings = { defaultLanguage: s.default_language, dateFormat: s.date_format, currency: s.currency.trim(), timezone: s.timezone, studentPortalEnabled: s.student_portal_enabled };
    }
    return { profile, schools, school, perms, roles, settings, platform: platform?.v ?? false, isParent };
  });

  const lang: Lang = isLang(langCookie) ? langCookie
    : isLang(built.profile?.preferred_language) ? built.profile.preferred_language
    : (built.settings?.defaultLanguage ?? "en");
    
  return {
    userId, email, fullName: built.profile?.full_name ?? "", phone: built.profile?.phone ?? null, lang,
    schools: built.schools, school: built.school, perms: new Set(built.perms), roles: built.roles,
    settings: built.settings, isPlatformAdmin: built.platform, 
    isParent: built.isParent, viewAsParent: viewMode === "parent" // NEW
  };
});

export async function getLang(): Promise<Lang> {
  const ctx = await getCtx();
  if (ctx) return ctx.lang;
  const v = (await cookies()).get("lang")?.value;
  return isLang(v) ? v : "en";
}

export async function getT() {
  return makeT(await getLang());
}

export async function requireUser(): Promise<Ctx> {
  const ctx = await getCtx();
  if (!ctx) redirect("/login");
  return ctx;
}

export async function requireSchool(perm?: string | readonly string[]): Promise<SchoolCtx> {
  const ctx = await requireUser();
  if (!ctx.school || !ctx.settings) {
    if (ctx.isPlatformAdmin && ctx.schools.length === 0) redirect("/platform");
    redirect(ctx.schools.length === 0 ? "/join" : "/suspended");
  }
  if (perm && !can(ctx, perm)) redirect("/forbidden");
  return { ...ctx, school: ctx.school, settings: ctx.settings, schoolId: ctx.school.schoolId };
}

export async function requirePlatformAdmin(): Promise<Ctx> {
  const ctx = await requireUser();
  if (!ctx.isPlatformAdmin) redirect("/forbidden");
  const assurance = await getAuthAssurance(ctx.userId);
  if (!assurance?.twoFactorEnabled) redirect("/security/two-factor");
  // Platform actions are high impact: require password + TOTP sign-in within 10 minutes.
  if (!assurance.fresh) redirect("/auth/reauth");
  return ctx;
}

export type DashboardKind = "owner" | "head" | "finance" | "teacher" | "parent";
export function dashboardKind(ctx: SchoolCtx): DashboardKind {
  // NEW: If they are viewing as a parent, return parent dashboard
  if (ctx.viewAsParent && ctx.isParent) return "parent";
  
  const r = new Set(ctx.roles);
  if (r.has("owner")) return "owner";
  if (r.has("headmaster")) return "head";
  if (r.has("accountant")) return "finance";
  if (r.has("teacher")) return "teacher";
  if (r.has("parent") || r.has("student")) return "parent";
  return can(ctx, "finance.view") && !can(ctx, "students.view") ? "finance" : "head";
}