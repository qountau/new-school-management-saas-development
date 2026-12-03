"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, parseForm, safe } from "@/lib/actions";
import { requireSchool } from "@/lib/context";
import { one, withUser } from "@/lib/db";
import { TICKET_CATEGORIES } from "@/dal/support";
import { text, uuid } from "@/lib/validation";

export async function createTicketAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool();
    const p = parseForm(z.object({
      subject: text(3, 160),
      body: text(10, 4000),
      category: z.enum(TICKET_CATEGORIES, { message: "v.required" }),
      priority: z.enum(["low", "normal", "high"], { message: "v.required" }).default("normal"),
    }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => db.query(
      "insert into public.support_tickets (school_id, subject, body, category, priority, created_by) values ($1,$2,$3,$4,$5,$6)",
      [ctx.schoolId, p.data.subject, p.data.body, p.data.category, p.data.priority, ctx.userId]));
    revalidatePath("/support");
    return done("sup.created");
  });
}

export async function replyTicketAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool();
    const p = parseForm(z.object({ ticket_id: uuid, body: text(2, 4000) }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => db.query(
      "insert into public.ticket_replies (school_id, ticket_id, body, author_user_id) values ($1,$2,$3,$4)",
      [ctx.schoolId, p.data.ticket_id, p.data.body, ctx.userId]));
    revalidatePath(`/support/${p.data.ticket_id}`);
    return done("msg.saved");
  });
}

/** School-side: close own ticket (resolved or no longer needed). */
export async function closeTicketAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool();
    const p = parseForm(z.object({ ticket_id: uuid, status: z.enum(["resolved", "closed"], { message: "v.required" }) }), fd);
    if (!p.ok) return p.state;
    // Ownership is proven deliberately: a school member may only close a ticket
    // they raised. RLS enforces the same rule, this keeps the error friendly.
    const owned = await withUser(ctx.userId, (db) => one<{ v: boolean }>(
      db, "select public.can_edit_support_ticket($1,$2) as v", [ctx.schoolId, p.data.ticket_id]));
    if (!owned?.v) return { ok: false, messageKey: "err.forbidden", ts: Date.now() };
    const r = await withUser(ctx.userId, (db) => db.query(
      `update public.support_tickets set status = $3, resolved_at = case when $3 = 'resolved' then now() else resolved_at end
       where school_id = $1 and id = $2`, [ctx.schoolId, p.data.ticket_id, p.data.status]));
    if (r.rowCount === 0) return { ok: false, messageKey: "err.forbidden", ts: Date.now() };
    revalidatePath(`/support/${p.data.ticket_id}`);
    return done("msg.saved");
  });
}

