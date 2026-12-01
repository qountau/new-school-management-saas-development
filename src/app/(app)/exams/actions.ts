"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, failed, parseForm, safe } from "@/lib/actions";
import { requireSchool } from "@/lib/context";
import { one, withUser } from "@/lib/db";
import { EXAM_KINDS, EXAM_STATUSES } from "@/dal/exams";
import { dateStr, optText, text, uuid } from "@/lib/validation";

const createSchema = z.object({
  name: text(2, 120),
  kind: z.enum(EXAM_KINDS, { message: "v.required" }),
  held_on: dateStr.refine((v) => v <= new Date(Date.now() + 60 * 3600_000).toISOString().slice(0, 10), { message: "v.date" }),
  max_marks: z.string({ message: "v.required" }).regex(/^\d{1,3}(\.\d{1,2})?$/, { message: "v.number" })
    .transform(Number).refine((v) => v >= 1 && v <= 1000, { message: "v.number" }),
});

export async function createExamAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("results.enter_marks");
    const p = parseForm(createSchema, fd);
    if (!p.ok) return p.state;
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
    let saved = 0;
    const errs: string[] = [];
    for (const [k, v] of fd.entries()) {
      if (!k.startsWith("marks_") || typeof v !== "string" || v.trim() === "") continue;
      const studentId = k.slice(6);
      if (!uuid.safeParse(studentId).success) continue;
      const marks = v.trim();
      if (!/^\d{1,3}(\.\d{1,2})?$/.test(marks)) {
        errs.push(studentId);
        continue;
      }
      try {
        await withUser(ctx.userId, (db) =>
          db.query("select public.enter_exam_marks($1,$2,$3,$4,$5)", [ctx.schoolId, examId, studentId, subjectId, marks]));
        saved += 1;
      } catch (e) {
        // Row-level failures (closed exam, wrong subject) roll back only that mark.
        if ((e as { code?: string }).code === "22023" || (e as { code?: string }).code === "55006") errs.push(studentId);
        else throw e;
      }
    }
    revalidatePath("/exams");
    if (errs.length > 0) return { ok: false, messageKey: "exam.marksRejected", ts: Date.now() };
    return saved > 0 ? done("exam.marksSaved") : failed("exam.noMarks");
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

