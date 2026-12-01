import "server-only";
import { redirect } from "next/navigation";
import type { Ctx, SchoolCtx } from "@/lib/context";
import { one, rows, withUser } from "@/lib/db";
import { PAGE_SIZE } from "@/lib/validation";
import { need } from "./guard";

export async function schoolSettingsData(ctx: SchoolCtx) {
  need(ctx, "settings.manage");
  return withUser(ctx.userId, async (db) => {
    const school = await one<{ name: string; school_type: string; registration_number: string | null; email: string | null; phone: string | null; region: string | null; district: string | null; address: string | null; slug: string }>(db,
      "select name, slug, school_type, registration_number, email, phone, region, district, address from public.schools where id = $1", [ctx.schoolId]);
    const settings = await one<{ default_language: string; date_format: string; currency: string; timezone: string; student_portal_enabled: boolean; admission_number_prefix: string }>(db,
      "select default_language, date_format, currency, timezone, student_portal_enabled, admission_number_prefix from public.school_settings where school_id = $1", [ctx.schoolId]);
    const campuses = await rows<{ id: string; name: string; code: string | null; address: string | null; is_main: boolean; status: string }>(db,
      "select id, name, code, address, is_main, status from public.campuses where school_id = $1 order by is_main desc, name", [ctx.schoolId]);
    return { school, settings, campuses };
  });
}

export async function membersData(ctx: SchoolCtx) {
  need(ctx, ["members.manage", "roles.manage"]);
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const members = ctx.perms.has("members.manage")
      ? await rows<{ id: string; status: string; full_name: string | null; roles: string[]; role_keys: string[]; is_me: boolean }>(db,
          `select m.id, m.status, p.full_name, coalesce(array_agg(r.name order by r.name) filter (where r.id is not null), '{}') as roles,
                  coalesce(array_agg(r.key) filter (where r.id is not null), '{}') as role_keys, (m.user_id = auth.uid()) as is_me
           from public.school_memberships m left join public.profiles p on p.id = m.user_id
           left join public.membership_roles mr on mr.school_id = m.school_id and mr.membership_id = m.id
           left join public.roles r on r.school_id = mr.school_id and r.id = mr.role_id
           where m.school_id = $1 and m.status <> 'removed' group by m.id, p.full_name order by m.created_at`, [s])
      : [];
    const roles = await rows<{ id: string; key: string; name: string; is_system: boolean; perm_count: number; member_count: number }>(db,
      `select r.id, r.key, r.name, r.is_system, (select count(*)::int from public.role_permissions rp where rp.school_id = r.school_id and rp.role_id = r.id) as perm_count,
              (select count(*)::int from public.membership_roles mr where mr.school_id = r.school_id and mr.role_id = r.id) as member_count
       from public.roles r where r.school_id = $1 order by r.is_system desc, r.name`, [s]);
    const permissions = await rows<{ id: string; key: string; module: string }>(db, "select id, key, module from public.permissions order by module, key", []);
    return { members, roles, permissions, myPerms: [...ctx.perms] };
  });
}

export async function staffData(ctx: SchoolCtx) {
  need(ctx, "staff.view");
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    return {
      // 🟢 FIXED: Added department_id and hired_on to the select and type
      employees: await rows<{ 
        id: string; 
        employee_number: string; 
        full_name: string; 
        job_title: string; 
        employment_type: string; 
        department_id: string | null;
        phone: string | null; 
        email: string | null; 
        hired_on: string | null;
        status: string; 
        department: string | null 
      }>(db,
        `select e.id, e.employee_number, e.full_name, e.job_title, e.employment_type, e.department_id, e.phone, e.email, e.hired_on, e.status, d.name as department
         from public.employees e 
         left join public.departments d on d.school_id = e.school_id and d.id = e.department_id 
         where e.school_id = $1 order by lower(e.full_name)`, [s]),
      departments: await rows<{ id: string; name: string; staff_count: number }>(db,
        "select d.id, d.name, (select count(*)::int from public.employees e where e.school_id = d.school_id and e.department_id = d.id and e.status <> 'terminated') as staff_count from public.departments d where d.school_id = $1 order by lower(d.name)", [s]),
    };
  });
}

export async function auditData(ctx: SchoolCtx, f: { page: number; entity?: string }) {
  need(ctx, "audit.view");
  return withUser(ctx.userId, async (db) => {
    const params: unknown[] = [ctx.schoolId];
    let where = "a.school_id = $1";
    if (f.entity && /^[a-z_]{3,40}$/.test(f.entity)) { params.push(f.entity); where += ` and a.entity_type = $2`; }
    return {
      total: (await one<{ n: number }>(db, `select count(*)::int as n from public.audit_logs a where ${where}`, params))?.n ?? 0,
      entities: await rows<{ entity_type: string }>(db, "select distinct entity_type from public.audit_logs where school_id = $1 order by 1", [ctx.schoolId]),
      list: await rows<{ id: string; action: string; entity_type: string; entity_id: string | null; created_at: Date; actor: string | null; changed: string[] | null; reason: string | null }>(db,
        `select a.id, a.action, a.entity_type, a.entity_id, a.created_at, p.full_name as actor, a.metadata -> 'changed_columns' as changed, a.metadata ->> 'reason' as reason
         from public.audit_logs a left join public.profiles p on p.id = a.actor_user_id where ${where}
         order by a.created_at desc limit ${PAGE_SIZE} offset ${(f.page - 1) * PAGE_SIZE}`, params),
    };
  });
}

export async function platformData(ctx: Ctx) {
  if (!ctx.isPlatformAdmin) redirect("/forbidden");
  // Operational metadata only. The database function refuses non-platform admins and returns no student or finance data.
  return withUser(ctx.userId, async (db) => {
    const schools = await rows<{ id: string; name: string; slug: string; school_type: string; status: string; region: string | null; created_at: Date; member_count: string }>(db, "select * from public.platform_list_schools()");
    return { schools };
  });
}