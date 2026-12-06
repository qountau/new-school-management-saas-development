import "server-only";
import type { SchoolCtx } from "@/lib/context";
import { one, rows, withUser } from "@/lib/db";
import { redirect } from "next/navigation";
import { isUuid } from "./guard";
import { PAGE_SIZE } from "@/lib/validation";

export const TICKET_CATEGORIES = ["billing", "technical", "data", "training", "other"] as const;
export const TICKET_STATUSES = ["open", "in_progress", "resolved", "closed"] as const;
export type Ticket = {
  id: string; ticket_number: number; subject: string; category: string; priority: string; status: string;
  created_at: Date; updated_at: Date; author: string | null; replies: number;
};

export async function ticketsOverview(ctx: SchoolCtx, f: { status?: string; page: number }) {
  const where = ["t.school_id = $1"];
  const params: unknown[] = [ctx.schoolId];
  if (f.status && (TICKET_STATUSES as readonly string[]).includes(f.status)) {
    params.push(f.status);
    where.push(`t.status = $${params.length}`);
  }
  return withUser(ctx.userId, async (db) => {
    const total = (await one<{ n: number }>(db,
      `select count(*)::int as n from public.support_tickets t where ${where.join(" and ")}`, params))?.n ?? 0;
    const list = await rows<Ticket>(db,
      `select t.id, t.ticket_number, t.subject, t.category, t.priority, t.status, t.created_at, t.updated_at,
              p.full_name as author, (select count(*)::int from public.ticket_replies r where r.school_id = t.school_id and r.ticket_id = t.id) as replies
       from public.support_tickets t left join public.profiles p on p.id = t.created_by
       where ${where.join(" and ")}
       order by (t.status in ('open', 'in_progress')) desc, t.created_at desc limit ${PAGE_SIZE} offset ${(f.page - 1) * PAGE_SIZE}`, params);
    return { list, total };
  });
}

export async function ticketDetail(ctx: SchoolCtx, id: string) {
  if (!isUuid(id)) return null;
  return withUser(ctx.userId, async (db) => {
    // Ask the same question the policy asks. RLS already refuses the row, but a query that
    // returns `null` because the database filtered it is indistinguishable from "no such
    // ticket", and an application that relies on that alone will silently 404 a person who is
    // entitled to the ticket the day a policy changes. The explicit predicate keeps the two in
    // step: `may_view_support_ticket_id` is the single definition (author, headmaster/school
    // admin, or the role the category routes to).
    const ticket = await one<Ticket & { body: string }>(db,
      `select t.id, t.ticket_number, t.subject, t.body, t.category, t.priority, t.status, t.created_at, t.updated_at,
              p.full_name as author
       from public.support_tickets t left join public.profiles p on p.id = t.created_by
       where t.school_id = $1 and t.id = $2
         and public.may_view_support_ticket_id(t.school_id, t.id)`, [ctx.schoolId, id]);
    if (!ticket) return null;
    const replies = await rows<{ id: string; body: string; created_at: Date; author: string | null; from_platform: boolean }>(db,
      `select r.id, r.body, r.created_at, p.full_name as author, r.from_platform
       from public.ticket_replies r left join public.profiles p on p.id = r.author_user_id
       where r.school_id = $1 and r.ticket_id = $2 order by r.created_at`, [ctx.schoolId, id]);
    return { ticket, replies };
  });
}

/** All tickets across schools (platform admin view), newest first. */
export async function platformTickets(ctx: { userId: string; isPlatformAdmin: boolean }, f: { status?: string; page: number }) {
  if (!ctx.isPlatformAdmin) redirect("/forbidden");
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.status && (TICKET_STATUSES as readonly string[]).includes(f.status)) {
    params.push(f.status);
    where.push(`t.status = $${params.length}`);
  }
  const cond = where.length ? "where " + where.join(" and ") : "";
  return withUser(ctx.userId, async (db) => {
    const total = (await one<{ n: number }>(db,
      `select count(*)::int as n from public.support_tickets t ${cond}`, params))?.n ?? 0;
    const list = await rows<Ticket & { school_name: string; school_id: string }>(db,
      `select t.id, t.school_id, s.name as school_name, t.ticket_number, t.subject, t.category, t.priority, t.status,
              t.created_at, t.updated_at, p.full_name as author,
              (select count(*)::int from public.ticket_replies r where r.school_id = t.school_id and r.ticket_id = t.id) as replies
       from public.support_tickets t join public.schools s on s.id = t.school_id
       left join public.profiles p on p.id = t.created_by
       ${cond} order by (t.status in ('open', 'in_progress')) desc, t.created_at desc limit ${PAGE_SIZE} offset ${(f.page - 1) * PAGE_SIZE}`, params);
    return { list, total };
  });
}

