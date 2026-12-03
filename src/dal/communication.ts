import "server-only";
import type { SchoolCtx } from "@/lib/context";
import { one, rows, withUser } from "@/lib/db";
import { likePattern } from "@/lib/db";
import { need } from "./guard";
import { PAGE_SIZE } from "@/lib/validation";

export const AUDIENCES = ["all", "staff", "guardians"] as const;
export type Announcement = {
  id: string; title: string; body: string; audience: string; status: string; publish_on: string; author: string | null;
};

export async function announcementsOverview(ctx: SchoolCtx) {
  need(ctx, "announcements.manage");
  return withUser(ctx.userId, async (db) => {
    const mine = await rows<Announcement>(db,
      `select a.id, a.title, a.body, a.audience, a.status, a.publish_on, p.full_name as author
       from public.announcements a left join public.profiles p on p.id = a.created_by
       where a.school_id = $1 order by a.created_at desc limit 50`, [ctx.schoolId]);
    return { mine };
  });
}

/** Published announcements visible to everyone in the school (incl. parents). */
export async function publishedAnnouncements(ctx: SchoolCtx) {
  return withUser(ctx.userId, async (db) => {
    const today = new Date().toISOString().slice(0, 10);
    const list = await rows<Announcement>(db,
      `select a.id, a.title, a.body, a.audience, a.status, a.publish_on, p.full_name as author
       from public.announcements a left join public.profiles p on p.id = a.created_by
       where a.school_id = $1 and a.status = 'published' and a.publish_on <= $2
       order by a.publish_on desc, a.created_at desc limit 20`, [ctx.schoolId, today]);
    return { list };
  });
}

export async function outboxOverview(ctx: SchoolCtx, f: { q?: string; status?: string; page: number }) {
  need(ctx, "messages.send");
  return withUser(ctx.userId, async (db) => {
    const where = ["m.school_id = $1"];
    const params: unknown[] = [ctx.schoolId];
    if (f.q) {
      params.push(likePattern(f.q));
      where.push(`(m.subject ilike $${params.length} or st.first_name || ' ' || st.last_name ilike $${params.length} or g.full_name ilike $${params.length})`);
    }
    if (f.status && ["queued", "processing", "accepted", "sent", "failed", "ambiguous"].includes(f.status)) {
      params.push(f.status);
      where.push(`m.status = $${params.length}`);
    }
    const total = (await one<{ n: number }>(db,
      `select count(*)::int as n from public.message_outbox m
       left join public.students st on st.school_id = m.school_id and st.id = m.student_id
       left join public.guardians g on g.school_id = m.school_id and g.id = m.guardian_id
       where ${where.join(" and ")}`, params))?.n ?? 0;
    const list = await rows<{
      id: string; subject: string; body: string; channel: string; status: string; sent_at: Date | null;
      created_at: Date; student: string | null; guardian: string | null; phone: string | null;
    }>(db,
      `select m.id, m.subject, m.body, m.channel, m.status, m.sent_at, m.created_at,
              st.first_name || ' ' || st.last_name as student, g.full_name as guardian, g.phone
       from public.message_outbox m
       left join public.students st on st.school_id = m.school_id and st.id = m.student_id
       left join public.guardians g on g.school_id = m.school_id and g.id = m.guardian_id
       where ${where.join(" and ")}
       order by m.created_at desc limit ${PAGE_SIZE} offset ${(f.page - 1) * PAGE_SIZE}`, params);
    return { list, total };
  });
}

