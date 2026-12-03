"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, parseForm, safe } from "@/lib/actions";
import { requireSchool } from "@/lib/context";
import { one } from "@/lib/db";
import { mutate, currentYearId } from "@/dal/academics";
import { bool, dateStr, optText, text, uuid } from "@/lib/validation";

const num = (min: number, max: number) => z.coerce.number({ message: "v.number" }).int({ message: "v.number" }).min(min, { message: "v.number" }).max(max, { message: "v.number" });
const after = <T extends { starts_on: string; ends_on: string }>(d: T) => d.ends_on > d.starts_on;
const endMsg = { message: "v.endAfterStart", path: ["ends_on"] };
const ok = (): ActionState => { revalidatePath("/academics"); return done("msg.saved"); };

const yearSchema = z.object({ name: text(2, 60), starts_on: dateStr, ends_on: dateStr, is_current: bool }).refine(after, endMsg);
export async function createYearAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("academics.manage");
    const p = parseForm(yearSchema, fd);
    if (!p.ok) return p.state;
    const d = p.data;
    await mutate(ctx, "academics.manage", async (db) => {
      if (d.is_current) {
        await db.query("update public.terms set is_current = false where school_id = $1 and is_current", [ctx.schoolId]);
        await db.query("update public.academic_years set is_current = false where school_id = $1 and is_current", [ctx.schoolId]);
      }
      await db.query("insert into public.academic_years (school_id, name, starts_on, ends_on, is_current) values ($1,$2,$3,$4,$5)", [ctx.schoolId, d.name, d.starts_on, d.ends_on, d.is_current]);
    });
    return ok();
  });
}

export async function setCurrentYearAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("academics.manage");
    const p = parseForm(z.object({ id: uuid }), fd);
    if (!p.ok) return p.state;
    await mutate(ctx, "academics.manage", async (db) => {
      const target = await one<{ id: string }>(db, "select id from public.academic_years where school_id = $1 and id = $2 for update", [ctx.schoolId, p.data.id]);
      if (!target) throw Object.assign(new Error("Academic year not found."), { code: "22023" });
      await db.query("update public.terms set is_current = false where school_id = $1 and is_current", [ctx.schoolId]);
      await db.query("update public.academic_years set is_current = false where school_id = $1 and is_current and id <> $2", [ctx.schoolId, target.id]);
      await db.query("update public.academic_years set is_current = true where school_id = $1 and id = $2", [ctx.schoolId, target.id]);
    });
    return ok();
  });
}

const termSchema = z.object({ academic_year_id: uuid, name: text(2, 60), term_number: num(1, 6), starts_on: dateStr, ends_on: dateStr, is_current: bool }).refine(after, endMsg);
export async function createTermAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("academics.manage");
    const p = parseForm(termSchema, fd);
    if (!p.ok) return p.state;
    const d = p.data;
    await mutate(ctx, "academics.manage", async (db) => {
      const year = await one<{ starts_on: string; ends_on: string; is_current: boolean }>(db,
        "select starts_on::text, ends_on::text, is_current from public.academic_years where school_id = $1 and id = $2 for update", [ctx.schoolId, d.academic_year_id]);
      if (!year || d.starts_on < year.starts_on || d.ends_on > year.ends_on || (d.is_current && !year.is_current)) {
        throw Object.assign(new Error("Term must be within its academic year; only a term in the current year can be current."), { code: "22023" });
      }
      if (d.is_current) await db.query("update public.terms set is_current = false where school_id = $1 and is_current", [ctx.schoolId]);
      await db.query("insert into public.terms (school_id, academic_year_id, name, term_number, starts_on, ends_on, is_current) values ($1,$2,$3,$4,$5,$6,$7)",
        [ctx.schoolId, d.academic_year_id, d.name, d.term_number, d.starts_on, d.ends_on, d.is_current]);
    });
    return ok();
  });
}

export async function setCurrentTermAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("academics.manage");
    const p = parseForm(z.object({ id: uuid }), fd);
    if (!p.ok) return p.state;
    await mutate(ctx, "academics.manage", async (db) => {
      const target = await one<{ id: string }>(db,
        `select t.id from public.terms t join public.academic_years y
           on y.school_id = t.school_id and y.id = t.academic_year_id and y.is_current
         where t.school_id = $1 and t.id = $2 for update of t`, [ctx.schoolId, p.data.id]);
      if (!target) throw Object.assign(new Error("Term is not in the current academic year."), { code: "22023" });
      await db.query("update public.terms set is_current = false where school_id = $1 and is_current and id <> $2", [ctx.schoolId, target.id]);
      await db.query("update public.terms set is_current = true where school_id = $1 and id = $2", [ctx.schoolId, target.id]);
    });
    return ok();
  });
}

const classSchema = z.object({ name: text(1, 60), level_group: z.enum(["primary", "secondary"], { message: "v.required" }), level_order: num(1, 20) });
export async function createClassAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("academics.manage");
    const p = parseForm(classSchema, fd);
    if (!p.ok) return p.state;
    await mutate(ctx, "academics.manage", (db) => db.query("insert into public.classes (school_id, name, level_group, level_order) values ($1,$2,$3,$4)", [ctx.schoolId, p.data.name, p.data.level_group, p.data.level_order]));
    return ok();
  });
}

const streamSchema = z.object({ class_id: uuid, name: text(1, 40), capacity: num(1, 500).optional() });
export async function createStreamAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("academics.manage");
    const p = parseForm(streamSchema, fd);
    if (!p.ok) return p.state;
    await mutate(ctx, "academics.manage", (db) => db.query("insert into public.streams (school_id, class_id, name, capacity) values ($1,$2,$3,$4)", [ctx.schoolId, p.data.class_id, p.data.name, p.data.capacity ?? null]));
    return ok();
  });
}

export async function createSubjectAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("academics.manage");
    const p = parseForm(z.object({ name: text(2, 80), code: optText(20) }), fd);
    if (!p.ok) return p.state;
    await mutate(ctx, "academics.manage", (db) => db.query("insert into public.subjects (school_id, name, code) values ($1,$2,$3)", [ctx.schoolId, p.data.name, p.data.code ?? null]));
    return ok();
  });
}

export async function attachSubjectAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("academics.manage");
    const p = parseForm(z.object({ class_id: uuid, subject_id: uuid }), fd);
    if (!p.ok) return p.state;
    await mutate(ctx, "academics.manage", (db) => db.query("insert into public.class_subjects (school_id, class_id, subject_id) values ($1,$2,$3) on conflict do nothing", [ctx.schoolId, p.data.class_id, p.data.subject_id]));
    return ok();
  });
}

const assignSchema = z.object({ membership_id: uuid, class_id: uuid, stream_id: uuid.optional(), subject_id: uuid.optional(), is_class_teacher: bool });
export async function assignTeacherAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("academics.manage");
    const p = parseForm(assignSchema, fd);
    if (!p.ok) return p.state;
    const d = p.data;
    await mutate(ctx, "academics.manage", async (db) => {
      const year = await currentYearId(db, ctx.schoolId);
      if (!year) throw Object.assign(new Error("Set a current academic year first."), { code: "22023" });
      await db.query("insert into public.teacher_assignments (school_id, academic_year_id, membership_id, class_id, stream_id, subject_id, is_class_teacher) values ($1,$2,$3,$4,$5,$6,$7)",
        [ctx.schoolId, year, d.membership_id, d.class_id, d.stream_id ?? null, d.subject_id ?? null, d.is_class_teacher]);
      void one;
    });
    return ok();
  });
}

