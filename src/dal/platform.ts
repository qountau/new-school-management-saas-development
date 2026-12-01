import "server-only";
import { one, rows, withUser } from "@/lib/db";
import { UUID_RE } from "@/lib/platform";

type Ctx = { userId: string };
export const PLATFORM_PAGE_SIZE = 20;

export type Overview = {
  schools_live: number; schools_active: number; schools_pending: number; schools_suspended: number; schools_closed: number;
  new_30d: number; subs_active: number; subs_past_due: number; subs_cancelled: number; subs_none: number;
  subs_expiring_30d: number; subs_overdue: number; mrr: string; collected_30d: string; students: number; members: number;
  schools_no_owner: number; tickets_open: number; tickets_high: number;
  plans: { key: string; name: string; schools: number }[]; as_of: string;
};
export async function platformOverview(ctx: Ctx): Promise<Overview> {
  return withUser(ctx.userId, async (db) => (await one<{ o: Overview }>(db, "select public.platform_overview() as o"))!.o);
}

export type DirRow = {
  id: string; name: string; slug: string; school_type: string; status: string; region: string | null; created_at: Date;
  students: number; members: number; plan_key: string | null; plan_name: string | null; sub_status: string | null; renews_on: string | null;
  total_count: string;
};
export type DirFilter = { q?: string; status?: string; sub?: string; plan?: string; sort?: string; dir?: string; page: number };
export async function platformDirectory(ctx: Ctx, f: DirFilter) {
  return withUser(ctx.userId, async (db) => {
    const list = await rows<DirRow>(
      db,
      "select id, name, slug, school_type, status, region, created_at, students, members, plan_key, plan_name, sub_status, renews_on::text, total_count::text from public.platform_directory($1,$2,$3,$4,$5,$6,$7,$8)",
      [f.q ?? null, f.status ?? null, f.sub ?? null, f.plan ?? null, f.sort ?? "created", f.dir ?? "desc", PLATFORM_PAGE_SIZE, (f.page - 1) * PLATFORM_PAGE_SIZE],
    );
    return { list, total: Number(list[0]?.total_count ?? 0) };
  });
}

export type SchoolDetail = {
  school: { id: string; name: string; slug: string; school_type: string; status: string; registration_number: string | null; email: string | null; phone: string | null; region: string | null; district: string | null; created_at: string };
  subscription: { plan_key: string; plan_name: string; status: string; renews_on: string | null; price_monthly: string; changed_at: string; changed_by: string | null; max_students: number; max_staff: number; max_sms: number } | null;
  usage: { students: number; students_30d: number; staff: number; members: number; campuses: number; sms_month: number };
  owners: { name: string | null; email: string | null; phone: string | null; since: string }[];
  plan_payments: { amount: string; method: string; reference: string | null; months: number; paid_through: string; created_at: string }[];
  tickets: { open: number; total: number; recent: { ticket_number: number; subject: string; status: string; priority: string; created_at: string }[] };
};
export async function platformSchool(ctx: Ctx, id: string): Promise<SchoolDetail | null> {
  if (!UUID_RE.test(id)) return null;
  return withUser(ctx.userId, async (db) => (await one<{ d: SchoolDetail | null }>(db, "select public.platform_school_detail($1) as d", [id]))?.d ?? null);
}

export type AuditRow = { id: string; created_at: Date; action: string; school_id: string | null; school_name: string | null; actor_name: string | null; metadata: Record<string, unknown>; total_count: string };
export async function platformAudit(ctx: Ctx, f: { schoolId?: string; page: number; size?: number }) {
  const size = f.size ?? PLATFORM_PAGE_SIZE;
  return withUser(ctx.userId, async (db) => {
    const list = await rows<AuditRow>(db, "select id, created_at, action, school_id, school_name, actor_name, metadata, total_count::text from public.platform_audit_feed($1,$2,$3)", [f.schoolId ?? null, size, (f.page - 1) * size]);
    return { list, total: Number(list[0]?.total_count ?? 0) };
  });
}

export type PlanRow = { key: string; name: string; price_monthly: string; max_students: number; max_staff: number; max_sms_per_month: number };
export async function activePlans(ctx: Ctx): Promise<PlanRow[]> {
  return withUser(ctx.userId, (db) => rows<PlanRow>(db, "select key, name, price_monthly::text, max_students, max_staff, max_sms_per_month from public.subscription_plans where is_active order by sort_order"));
}
