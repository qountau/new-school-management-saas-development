import "server-only";
import { can, type SchoolCtx } from "@/lib/context";
import { one, rows, withUser, type Db } from "@/lib/db";
import type { GradeBand } from "@/lib/grading";
import { isUuid } from "./guard";

/**
 * Grading scales and teacher remarks (V2).
 *
 * Neither of these functions decides access. `school_grading_scales` and
 * `student_report_remarks` both run under RLS, so a caller who should not write gets
 * 42501 from the database whether they came through this file, a server action, or a
 * psql prompt. What this file adds is the shape the pages need and the one place the
 * error is translated into something a page can render.
 */

export type GradingScaleRow = GradeBand & { id: string };

export async function gradingScale(ctx: SchoolCtx): Promise<GradingScaleRow[]> {
  return withUser(ctx.userId, async (db) => {
    const list = await rows<{ id: string; name: string; min_percentage: string; max_percentage: string; description: string | null }>(
      db,
      `select id, name, min_percentage::text, max_percentage::text, description
         from public.school_grading_scales
        where school_id = $1
        order by min_percentage desc`,
      [ctx.schoolId]);
    return list.map((r) => ({
      id: r.id,
      name: r.name,
      min: Number(r.min_percentage),
      max: Number(r.max_percentage),
      description: r.description,
    }));
  });
}

/**
 * Which percentage each band starts at, and the band above it ends at — the data the
 * settings table needs to show "79.5 → B" style guidance without the page doing
 * arithmetic of its own.
 */
export function describeBands(bands: GradeBand[]): { name: string; range: string; description: string }[] {
  return [...bands]
    .sort((a, b) => b.min - a.min)
    .map((b) => ({
      name: b.name,
      range: `${formatPct(b.min)} – ${formatPct(b.max)}`,
      description: b.description ?? "",
    }));
}

const formatPct = (v: number) => (Number.isInteger(v) ? `${v}%` : `${v.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}%`);

/**
 * Replace the school's scale with `bands`, in one transaction.
 *
 * Replace, not merge: a scale is read as a whole (a band is only meaningful against
 * its neighbours), and editing two bands one request at a time can pass through a
 * state where they overlap even though each individual write was valid. Doing it in
 * one transaction means the exclusion constraint sees the final state exactly once —
 * the intermediate "delete then insert" cannot be observed by a concurrent report
 * card either, because the delete is not committed until the inserts are.
 */
export async function replaceGradingScale(
  ctx: SchoolCtx,
  bands: GradeBand[],
): Promise<{ ok: true } | { ok: false; reason: "forbidden" } | { ok: false; reason: "overlap"; constraint: string }> {
  return withUser(ctx.userId, async (db) => {
    try {
      await db.query("delete from public.school_grading_scales where school_id = $1", [ctx.schoolId]);
      for (const band of bands) {
        await db.query(
          `insert into public.school_grading_scales (school_id, name, min_percentage, max_percentage, description)
           values ($1,$2,$3,$4,$5)`,
          [ctx.schoolId, band.name.trim(), band.min, band.max, band.description?.trim() || null]);
      }
      return { ok: true } as const;
    } catch (error) {
      const e = error as { code?: string; constraint?: string };
      // 23P01 is exclusion_violation — the overlap constraint fired.
      if (e.code === "23P01") return { ok: false, reason: "overlap", constraint: e.constraint ?? "" } as const;
      if (e.code === "42501") return { ok: false, reason: "forbidden" } as const;
      throw error;
    }
  });
}

export type Remark = { text: string; updatedAt: string; author: string | null; updatedBy: string | null };

/** The remark for one pupil and period, or null when nobody has written one. */
export async function reportRemark(ctx: SchoolCtx, studentId: string, academicYearId: string, termId: string): Promise<Remark | null> {
  if (!isUuid(studentId) || !isUuid(academicYearId) || !isUuid(termId)) return null;
  return withUser(ctx.userId, async (db) => {
    const row = await one<{ remark: string; updated_at: string; author: string | null; updated_by: string | null }>(
      db,
      `select r.remark, r.updated_at::text as updated_at,
              (select nullif(btrim(p.full_name), '') from public.profiles p where p.id = r.updated_by) as author,
              r.updated_by
         from public.student_report_remarks r
        where r.school_id = $1 and r.student_id = $2 and r.academic_year_id = $3 and r.term_id = $4`,
      [ctx.schoolId, studentId, academicYearId, termId]);
    return row ? { text: row.remark, updatedAt: row.updated_at, author: row.author, updatedBy: row.updated_by } : null;
  });
}

/**
 * The period a remark is written for: the current year and its current term.
 *
 * A remark is always for a specific term, so the page cannot offer the box without
 * one. Returning null is a real state (a school that has not set a current term) and
 * the card renders an explanation rather than a form that would fail on submit.
 */
export async function currentReportPeriod(ctx: SchoolCtx): Promise<{ yearId: string; yearName: string; termId: string; termName: string } | null> {
  return withUser(ctx.userId, async (db) => {
    const row = await one<{ year_id: string; year_name: string; term_id: string; term_name: string }>(
      db,
      `select y.id as year_id, y.name as year_name, t.id as term_id, t.name as term_name
         from public.academic_years y
         join public.terms t on t.school_id = y.school_id and t.academic_year_id = y.id and t.is_current
        where y.school_id = $1 and y.is_current
        limit 1`,
      [ctx.schoolId]);
    return row ? { yearId: row.year_id, yearName: row.year_name, termId: row.term_id, termName: row.term_name } : null;
  });
}

/**
 * The remark for one pupil, in one period, updated in place.
 *
 * A single upsert rather than read-then-branch: two tabs saving at once would
 * otherwise both read "no row" and both insert, and the unique constraint would fail
 * the second with 23505 the user cannot act on. `on conflict` makes the second an
 * update, which is what the person pressing Save meant.
 *
 * `created_by` is set on insert only, so the audit trail keeps who first wrote it even
 * after a headmaster edits it; `updated_by` moves with every edit. The database enforces
 * both halves of that (trigger `student_report_remarks_author`): an editor cannot repoint
 * the signature at a colleague, and cannot reassign the original author.
 */
export async function saveRemark(
  ctx: SchoolCtx,
  input: { studentId: string; academicYearId: string; termId: string; text: string },
): Promise<{ ok: true } | { ok: false; reason: "forbidden" | "invalid-period" }> {
  if (!isUuid(input.studentId) || !isUuid(input.academicYearId) || !isUuid(input.termId)) return { ok: false, reason: "invalid-period" };
  return withUser(ctx.userId, async (db) => {
    try {
      await db.query(
        `insert into public.student_report_remarks
           (school_id, student_id, academic_year_id, term_id, remark, created_by, updated_by)
         values ($1,$2,$3,$4,$5,$6,$6)
         on conflict (school_id, student_id, academic_year_id, term_id)
         do update set remark = excluded.remark, updated_by = excluded.updated_by`,
        [ctx.schoolId, input.studentId, input.academicYearId, input.termId, input.text.trim(), ctx.userId]);
      return { ok: true } as const;
    } catch (error) {
      const e = error as { code?: string; message?: string };
      if (e.code === "42501") return { ok: false, reason: "forbidden" } as const;
      // The period trigger raises 23514 with a deliberate message.
      if (e.code === "23514") return { ok: false, reason: "invalid-period" } as const;
      throw error;
    }
  });
}

/**
 * May this caller write a remark for this pupil? Used only to decide whether to draw
 * the box. The database refuses the write regardless — this keeps the page from
 * offering a control that would bounce.
 *
 * It asks the same predicate the RLS policy asks (`teaches_student`), plus the
 * permission and the school-wide remit, so the button and the policy cannot disagree.
 */
export async function canWriteRemark(ctx: SchoolCtx, studentId: string): Promise<boolean> {
  if (!isUuid(studentId)) return false;
  if (!can(ctx, "results.manage_remarks")) return false;
  return withUser(ctx.userId, async (db) => {
    const row = await one<{ v: boolean }>(db,
      `select (public.teaches_student($1,$2)
               or (public.has_permission($1,'results.view')
                   and (public.has_permission($1,'results.manage')
                        or public.has_permission($1,'academics.manage')
                        or public.has_permission($1,'students.update')
                        or public.has_permission($1,'members.manage')))) as v`,
      [ctx.schoolId, studentId]);
    return row?.v ?? false;
  });
}

/** Exposed for the settings page's "which permissions did I get" copy — no query. */
export const GRADING_PERMISSION = "academics.manage_grading";
export const REMARKS_PERMISSION = "results.manage_remarks";
export type { Db };
