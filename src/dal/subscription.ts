import "server-only";
import type { SchoolCtx } from "@/lib/context";
import { one, rows, withUser } from "@/lib/db";
import { need } from "./guard";

export type PlanInfo = {
  key: string; name: string; description: string; max_students: number; max_staff: number;
  max_sms_per_month: number; price_monthly: string;
};
export type Usage = { students: number; staff: number; sms: number };

/** The school's own plan and usage. Any active member may see this. */
export async function planOverview(ctx: SchoolCtx) {
  return withUser(ctx.userId, async (db) => {
    const plan = await one<PlanInfo>(db, "select key, name, description, max_students, max_staff, max_sms_per_month, price_monthly::text from public.my_plan($1)", [ctx.schoolId]);
    const usage = await one<Usage>(db, "select (usage_counts($1) ->> 'students')::int as students, (usage_counts($1) ->> 'staff')::int as staff, (usage_counts($1) ->> 'sms')::int as sms", [ctx.schoolId]);
    const sub = await one<{ status: string; renews_on: string | null }>(db,
      "select status, renews_on::text from public.school_subscriptions where school_id = $1", [ctx.schoolId]);
    return { plan, usage, sub };
  });
}

/** Plans catalogue + per-school subscription (platform admin view). */
export async function platformPlans(ctx: { userId: string }, schools: { id: string; name: string }[]) {
  return withUser(ctx.userId, async (db) => {
    const plans = await rows<PlanInfo>(db, "select key, name, description, max_students, max_staff, max_sms_per_month, price_monthly::text from public.subscription_plans where is_active order by sort_order", []);
    const subs = await rows<{ school_id: string; plan_key: string; status: string }>(db,
      "select school_id, plan_key, status from public.school_subscriptions", []);
    return { plans, subs, schools };
  });
}


export type AccessState = { state: "trial" | "active" | "grace" | "past_due" | "expired" | "cancelled" | "none"; plan?: string; renews_on?: string | null; days_left?: number | null };
/** Subscription lifecycle for the banner. Never throws: a missing function must not take the school app down. */
export async function schoolAccessState(ctx: { userId: string; schoolId: string }): Promise<AccessState> {
  try {
    const r = await withUser(ctx.userId, (db) => one<{ s: AccessState }>(db, "select public.school_access_state($1) as s", [ctx.schoolId]));
    return r?.s ?? { state: "none" };
  } catch { return { state: "none" }; }
}
