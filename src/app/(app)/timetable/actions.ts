"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, failed, parseForm, safe } from "@/lib/actions";
import { requireSchool } from "@/lib/context";
import { one, withUser } from "@/lib/db";
import { dateStr, optText, text, uuid } from "@/lib/validation";

const timeStr = z.string({ message: "v.required" }).regex(/^([01]\d|2[0-3]):[0-5]\d$/, { message: "v.date" });
const today = () => new Date().toISOString().slice(0, 10);

const slotSchema = z.object({
  class_id: uuid,
  stream_id: uuid.optional(),
  weekday: z.coerce.number().int().min(1).max(7),
  period: z.coerce.number().int().min(1).max(12),
  subject_id: uuid.optional(),
  membership_id: uuid.optional(),
  room: optText(40),
  starts_at: timeStr,
  ends_at: timeStr,
}).refine((slot) => slot.ends_at > slot.starts_at, { message: "v.endAfterStart", path: ["ends_at"] });

export async function saveSlotAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("academics.manage");
    const p = parseForm(slotSchema, fd);
    if (!p.ok) return p.state;
    const d = p.data;
    if (d.stream_id && !d.subject_id) {
      // fine: a stream slot may have no subject (e.g. assembly)
    }
    try {
      await withUser(ctx.userId, async (db) => {
        const year = await one<{ id: string }>(db, "select id from public.academic_years where school_id = $1 and is_current", [ctx.schoolId]);
        if (!year) throw Object.assign(new Error("no year"), { code: "22023" });
        await db.query(
          `insert into public.timetable_slots (school_id, academic_year_id, class_id, stream_id, weekday, period, subject_id, membership_id, room, starts_at, ends_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [ctx.schoolId, year.id, d.class_id, d.stream_id ?? null, d.weekday, d.period, d.subject_id ?? null, d.membership_id ?? null, d.room ?? null, d.starts_at, d.ends_at]);
      });
    } catch (e) {
      if ((e as { code?: string }).code === "23505") return failed("tt.conflict");
      throw e;
    }
    revalidatePath("/timetable");
    return done("msg.saved");
  });
}

export async function removeSlot(fd: FormData): Promise<void> {
  await deleteSlotAction(null, fd);
}

export async function deleteSlotAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("academics.manage");
    const p = parseForm(z.object({ id: uuid }), fd);
    if (!p.ok) return p.state;
    const r = await withUser(ctx.userId, (db) => db.query(
      "delete from public.timetable_slots where school_id = $1 and id = $2", [ctx.schoolId, p.data.id]));
    if (r.rowCount === 0) return failed("err.forbidden");
    revalidatePath("/timetable");
    return done("msg.saved");
  });
}

