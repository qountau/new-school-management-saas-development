"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, failed, safe } from "@/lib/actions";
import { requireSchool } from "@/lib/context";
import { replaceGradingScale, saveRemark } from "@/dal/grading";
import { validateScale, GRADE_DESCRIPTION_MAX, GRADE_NAME_MAX, type GradeBand } from "@/lib/grading";
import { uuid } from "@/lib/validation";

/**
 * Server actions for grading scales and teacher remarks.
 *
 * Both call `requireSchool(permission)` first, so the same refusal happens whether the
 * request came from the rendered form or from a hand-crafted POST to the action id.
 * The database then refuses independently — RLS and the exclusion constraint — which is
 * what makes the sabotage tests meaningful.
 */

const bandSchema = z.object({
  name: z.string({ message: "v.required" }).trim().min(1, { message: "v.required" }).max(GRADE_NAME_MAX, { message: "v.tooLong" }),
  min: z.coerce.number({ message: "v.invalid" }).min(0, { message: "v.range" }).max(100, { message: "v.range" }),
  max: z.coerce.number({ message: "v.invalid" }).min(0, { message: "v.range" }).max(100, { message: "v.range" }),
  description: z.string().trim().max(GRADE_DESCRIPTION_MAX, { message: "v.tooLong" }).optional(),
});

/**
 * Save the whole scale.
 *
 * The form posts flat fields — band_name_1, band_min_1, ... — rather than JSON, so the
 * action is a plain HTML form that works without client JavaScript, and the hidden
 * `band_count` field tells it how many rows to read. Reading a fixed maximum instead
 * would let a crafted POST write bands the form never showed.
 */
export async function saveGradingScaleAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("academics.manage_grading");

    const rawCount = Number(fd.get("band_count") ?? 0);
    if (!Number.isInteger(rawCount) || rawCount < 0 || rawCount > 26) return failed("v.invalid");

    const bands: GradeBand[] = [];
    const fieldErrors: Record<string, string> = {};
    for (let i = 1; i <= rawCount; i += 1) {
      const name = String(fd.get(`band_name_${i}`) ?? "").trim();
      const min = String(fd.get(`band_min_${i}`) ?? "").trim();
      const max = String(fd.get(`band_max_${i}`) ?? "").trim();
      // A fully blank row is the user leaving a spare row alone, not an error.
      if (!name && !min && !max) continue;
      const parsed = bandSchema.safeParse({ name, min, max, description: String(fd.get(`band_desc_${i}`) ?? "").trim() || undefined });
      if (!parsed.success) {
        fieldErrors[`band_name_${i}`] = parsed.error.issues[0]?.message ?? "v.invalid";
        continue;
      }
      bands.push({ name: parsed.data.name, min: parsed.data.min, max: parsed.data.max, description: parsed.data.description ?? null });
    }
    if (Object.keys(fieldErrors).length > 0) return { ok: false, messageKey: "err.fixFields", errors: fieldErrors, ts: Date.now() };

    // Validate before touching the database so the user gets a sentence, not 23P01.
    // The database constraint still runs on top of this: it is the authority, this is
    // the explanation.
    const problems = validateScale(bands, { requireCoverage: true });
    if (problems.length > 0) return { ok: false, message: describeProblems(problems), ts: Date.now() };

    const result = await replaceGradingScale(ctx, bands);
    if (!result.ok) {
      if (result.reason === "forbidden") return failed("err.forbidden");
      return { ok: false, message: "Two grade bands overlap. Each band must cover a range no other band covers.", ts: Date.now() };
    }
    revalidatePath("/settings/academics/grading");
    // A saved scale changes every report card in the school.
    revalidatePath("/students", "layout");
    return done("msg.saved");
  });
}

const remarkSchema = z.object({
  student_id: uuid,
  academic_year_id: uuid,
  term_id: uuid,
  remark: z.string({ message: "v.required" }).trim().min(2, { message: "v.tooShort" }).max(1000, { message: "v.tooLong" }),
});

export async function saveTeacherRemarkAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    // The permission half of the guard. The pupil half is the RLS policy, which asks
    // teaches_student() — the same predicate the report card uses.
    const ctx = await requireSchool("results.manage_remarks");
    const parsed = remarkSchema.safeParse({
      student_id: String(fd.get("student_id") ?? ""),
      academic_year_id: String(fd.get("academic_year_id") ?? ""),
      term_id: String(fd.get("term_id") ?? ""),
      remark: String(fd.get("remark") ?? ""),
    });
    if (!parsed.success) {
      const errors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const field = String(issue.path[0] ?? "_");
        if (!errors[field]) errors[field] = issue.message.startsWith("v.") ? issue.message : "v.invalid";
      }
      return { ok: false, messageKey: "err.fixFields", errors, ts: Date.now() };
    }

    const result = await saveRemark(ctx, {
      studentId: parsed.data.student_id,
      academicYearId: parsed.data.academic_year_id,
      termId: parsed.data.term_id,
      text: parsed.data.remark,
    });
    if (!result.ok) {
      // A teacher outside the pupil's classes lands here, and says so plainly rather
      // than showing a generic failure the user would retry.
      if (result.reason === "forbidden") return failed("err.forbidden");
      return failed("err.invalid");
    }
    revalidatePath(`/students/${parsed.data.student_id}`);
    revalidatePath(`/students/${parsed.data.student_id}/report-card`);
    return done("msg.saved");
  });
}

/** One sentence naming the actual conflict, because "invalid" teaches nobody anything. */
function describeProblems(problems: ReturnType<typeof validateScale>): string {
  const parts: string[] = [];
  for (const p of problems) {
    if (p.kind === "empty") parts.push("Add at least one grade band.");
    if (p.kind === "duplicate-name") parts.push(`Two bands are both called "${p.name}".`);
    if (p.kind === "bounds") parts.push(`"${p.name}" must be between 0 and 100, with the lower value first.`);
    if (p.kind === "overlap") parts.push(`"${p.a}" and "${p.b}" overlap. Bands may not share a boundary either — if "${p.a}" ends at 79, "${p.b}" must start at 80.`);
    if (p.kind === "gap") parts.push(`Nothing covers the range below ${p.after === "—" ? "the first band" : `"${p.after}"`} (from ${p.from}%). The scale must cover 0 to 100 so no mark is left without a grade.`);
  }
  return [...new Set(parts)].join(" ");
}
