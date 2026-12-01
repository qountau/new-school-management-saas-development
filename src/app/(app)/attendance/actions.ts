"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, failed, formToObject, parseForm, safe } from "@/lib/actions";
import { requireSchool } from "@/lib/context";
import { withUser } from "@/lib/db";
import { ATT_STATUSES, saveAttendance, type AttStatus } from "@/dal/attendance";
import { dateStr, text, uuid } from "@/lib/validation";

const saveSchema = z.object({
  class_id: uuid,
  stream_id: uuid.optional(),
  date: dateStr.refine((v) => v <= new Date(Date.now() + 14 * 3600_000).toISOString().slice(0, 10), { message: "v.date" }),
});

export async function saveAttendanceAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("attendance.record");
    const p = parseForm(saveSchema, fd);
    if (!p.ok) return p.state;
    const entries: Record<string, AttStatus> = {};
    for (const [k, v] of Object.entries(formToObject(fd))) {
      if (!k.startsWith("status_") || !v) continue;
      const id = k.slice(7);
      if (!uuid.safeParse(id).success || !(ATT_STATUSES as readonly string[]).includes(v)) continue;
      entries[id] = v as AttStatus;
    }
    try {
      await saveAttendance(ctx, p.data.class_id, p.data.stream_id ?? null, p.data.date, entries);
    } catch (e) {
      if ((e as { code?: string }).code === "23505") return failed("att.alreadySubmitted");
      throw e;
    }
    revalidatePath("/attendance");
    revalidatePath("/dashboard");
    return done("att.saved");
  });
}

const correctSchema = z.object({
  record_id: uuid,
  student_id: uuid,
  status: z.enum(ATT_STATUSES, { message: "v.required" }),
  reason: text(5, 300),
});

export async function correctAttendanceAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("attendance.correct");
    const p = parseForm(correctSchema, fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => db.query("select public.correct_attendance($1,$2,$3,$4)", [ctx.schoolId, p.data.record_id, p.data.status, p.data.reason]));
    revalidatePath(`/students/${p.data.student_id}`);
    return done("att.correctionSaved");
  });
}


