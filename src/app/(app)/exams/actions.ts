"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, failed, parseForm, safe } from "@/lib/actions";
import { requireSchool } from "@/lib/context";
import { one, withUser } from "@/lib/db";
import { EXAM_KINDS, EXAM_STATUSES } from "@/dal/exams";
import { dateStr, optText, text, uuid } from "@/lib/validation";
import { todayIn } from "@/lib/format";

const createSchema = z.object({
  name: text(2, 120),
  kind: z.enum(EXAM_KINDS, { message: "v.required" }),
  // Bounded AFTER parse, in the school's timezone: an exam cannot be dated in the future, and
  // "today" must be the school's today, not the server's UTC today (finding S6-04).
  held_on: dateStr,
  max_marks: z.string({ message: "v.required" }).regex(/^\d{1,3}(\.\d{1,2})?$/, { message: "v.number" })
    .transform(Number).refine((v) => v >= 1 && v <= 1000, { message: "v.number" }),
});

export async function createExamAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("results.enter_marks");
    const p = parseForm(createSchema, fd);
    if (!p.ok) return p.state;
    if (p.data.held_on > todayIn(ctx.settings.timezone))
      return { ok: false, errors: { held_on: "v.date" }, messageKey: "err.fixFields", ts: Date.now() };
    const year = await withUser(ctx.userId, (db) => one<{ id: string }>(db, "select id from public.academic_years where school_id = $1 and is_current", [ctx.schoolId]));
    if (!year) return failed("exam.noYear");
    await withUser(ctx.userId, (db) =>
      db.query("insert into public.exams (school_id, academic_year_id, name, kind, held_on, max_marks) values ($1,$2,$3,$4,$5,$6)",
        [ctx.schoolId, year.id, p.data.name, p.data.kind, p.data.held_on, String(p.data.max_marks)]));
    revalidatePath("/exams");
    return done("msg.saved");
  });
}

/** Marks entry: one submission per exam+subject, any number of students. */
export async function saveMarksAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("results.enter_marks");
    const examId = String(fd.get("exam_id") ?? "");
    const subjectId = String(fd.get("subject_id") ?? "");
    if (!uuid.safeParse(examId).success || !uuid.safeParse(subjectId).success) return failed("err.invalid");
    const marksToSave: { studentId: string; marks: string }[] = [];
    for (const [k, v] of fd.entries()) {
      if (!k.startsWith("marks_") || typeof v !== "string" || v.trim() === "") continue;
      const studentId = k.slice(6);
      const marks = v.trim();
      if (!uuid.safeParse(studentId).success || !/^\d{1,3}(\.\d{1,2})?$/.test(marks)) {
        return { ok: false, messageKey: "exam.marksRejected", ts: Date.now() };
      }
      marksToSave.push({ studentId, marks });
    }
    if (marksToSave.length === 0) return failed("exam.noMarks");
    try {
      // The register is one logical submission: one invalid/unauthorized mark must
      // roll back every mark rather than leave a partially saved class register.
      await withUser(ctx.userId, async (db) => {
        for (const mark of marksToSave) {
          await db.query("select public.enter_exam_marks($1,$2,$3,$4,$5)",
            [ctx.schoolId, examId, mark.studentId, subjectId, mark.marks]);
        }
      });
    } catch (e) {
      if ((e as { code?: string }).code === "22023" || (e as { code?: string }).code === "55006") {
        return { ok: false, messageKey: "exam.marksRejected", ts: Date.now() };
      }
      throw e;
    }
    revalidatePath("/exams");
    return done("exam.marksSaved");
  });
}

const statusSchema = z.object({ exam_id: uuid, status: z.enum(EXAM_STATUSES, { message: "v.required" }) });

export async function setExamStatusAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const p = parseForm(statusSchema, fd);
    if (!p.ok) return p.state;
    const ctx = await requireSchool(p.data.status === "pending" ? "results.enter_marks" : "results.approve");
    await withUser(ctx.userId, (db) => db.query("select public.set_exam_status($1,$2,$3)", [ctx.schoolId, p.data.exam_id, p.data.status]));
    revalidatePath("/exams");
    revalidatePath("/dashboard");
    return done("msg.saved");
  });
}

