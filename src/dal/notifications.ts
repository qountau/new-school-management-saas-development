import "server-only";
import type { SchoolCtx } from "@/lib/context";
import { rows, withUser } from "@/lib/db";

export type Notification = {
  id: string; kind: string; title: string; body: string; link: string | null; read_at: Date | null; created_at: Date;
};

/** The signed-in user's own notifications across their schools. */
export async function myNotifications(ctx: { userId: string }, unreadOnly = false) {
  return withUser(ctx.userId, async (db) =>
    rows<Notification>(db,
      `select id, kind, title, body, link, read_at, created_at from public.notifications
       where user_id = $1 ${unreadOnly ? "and read_at is null" : ""}
       order by created_at desc limit 30`, [ctx.userId]));
}

export async function unreadCount(ctx: { userId: string }): Promise<number> {
  const { one } = await import("@/lib/db");
  return withUser(ctx.userId, async (db) =>
    (await one<{ n: number }>(db, "select count(*)::int as n from public.notifications where user_id = $1 and read_at is null", [ctx.userId]))?.n ?? 0);
}

