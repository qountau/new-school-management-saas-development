"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, failed, parseForm, safe } from "@/lib/actions";
import { requireSchool } from "@/lib/context";
import { one, withUser } from "@/lib/db";
import { AUDIENCES } from "@/dal/communication";
import { dateStr, text, uuid } from "@/lib/validation";

export async function createAnnouncementAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("announcements.manage");
    const p = parseForm(z.object({
      title: text(3, 160),
      body: text(3, 4000),
      audience: z.enum(AUDIENCES, { message: "v.required" }),
      publish_on: dateStr.optional(),
      draft: z.string().optional(),
    }), fd);
    if (!p.ok) return p.state;
    const row = await withUser(ctx.userId, (db) => one<{ id: string }>(db,
      `insert into public.announcements (school_id, title, body, audience, status, publish_on, created_by)
       values ($1,$2,$3,$4,$5,coalesce($6, current_date),$7) returning id`,
      [ctx.schoolId, p.data.title, p.data.body, p.data.audience, p.data.draft === "on" ? "draft" : "published", p.data.publish_on ?? null, ctx.userId]));
    if (!row) return failed("err.generic");
    if (p.data.draft !== "on") {
      await withUser(ctx.userId, (db) => db.query("select public.notify_announcement($1,$2)", [ctx.schoolId, row.id]));
    }
    revalidatePath("/announcements");
    revalidatePath("/dashboard");
    return done(p.data.draft === "on" ? "ann.draftSaved" : "ann.published");
  });
}

export async function publishAnnouncement(fd: FormData): Promise<void> {
  await publishAnnouncementAction(null, fd);
}

export async function publishAnnouncementAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("announcements.manage");
    const p = parseForm(z.object({ id: uuid }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, async (db) => {
      const r = await db.query(
        "update public.announcements set status = 'published', publish_on = current_date where school_id = $1 and id = $2 and status = 'draft'",
        [ctx.schoolId, p.data.id]);
      if (r.rowCount === 0) throw Object.assign(new Error("not found"), { code: "P0002" });
      await db.query("select public.notify_announcement($1,$2)", [ctx.schoolId, p.data.id]);
    });
    revalidatePath("/announcements");
    return done("ann.published");
  });
}

export async function deleteAnnouncementAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("announcements.manage");
    const p = parseForm(z.object({ id: uuid }), fd);
    if (!p.ok) return p.state;
    const r = await withUser(ctx.userId, (db) => db.query(
      "delete from public.announcements where school_id = $1 and id = $2", [ctx.schoolId, p.data.id]));
    if (r.rowCount === 0) return failed("err.forbidden");
    revalidatePath("/announcements");
    return done("msg.saved");
  });
}

export async function sendMessageAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("messages.send");
    const p = parseForm(z.object({
      student_id: uuid,
      subject: text(2, 160),
      body: text(2, 2000),
      channel: z.enum(["sms", "email"], { message: "v.required" }),
    }), fd);
    if (!p.ok) return p.state;
    const n = await withUser(ctx.userId, (db) => one<{ n: number }>(db,
      "select public.send_message($1,$2,$3,$4,$5) as n",
      [ctx.schoolId, p.data.student_id, p.data.subject, p.data.body, p.data.channel]));
    revalidatePath("/messages");
    return { ok: true, messageKey: "msg.queued", ts: Date.now() };
  });
}

