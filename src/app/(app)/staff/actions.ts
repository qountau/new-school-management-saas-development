"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, parseForm, safe } from "@/lib/actions";
import { requireSchool } from "@/lib/context";
import { withUser } from "@/lib/db";
import { optDate, optEmail, optPhone, text, uuid } from "@/lib/validation";

export async function createDepartmentAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("staff.manage");
    const p = parseForm(z.object({ name: text(2, 100) }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => db.query("insert into public.departments (school_id, name) values ($1,$2)", [ctx.schoolId, p.data.name]));
    revalidatePath("/staff");
    return done("msg.saved");
  });
}

const employeeSchema = z.object({
  employee_number: text(1, 40), full_name: text(2, 160), job_title: text(2, 100),
  employment_type: z.enum(["permanent", "contract", "part_time", "volunteer"], { message: "v.required" }),
  department_id: uuid.optional(), phone: optPhone, email: optEmail, hired_on: optDate,
});

export async function createEmployeeAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("staff.manage");
    const p = parseForm(employeeSchema, fd);
    if (!p.ok) return p.state;
    const d = p.data;
    await withUser(ctx.userId, (db) => db.query(
      "insert into public.employees (school_id, employee_number, full_name, job_title, employment_type, department_id, phone, email, hired_on) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [ctx.schoolId, d.employee_number, d.full_name, d.job_title, d.employment_type, d.department_id ?? null, d.phone ?? null, d.email ?? null, d.hired_on ?? null]));
    revalidatePath("/staff");
    return done("msg.saved");
  });
}

// 🟢 NEW: Edit Employee Action
export async function editEmployeeAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("staff.manage");
    const p = parseForm(employeeSchema.extend({ id: uuid }), fd);
    if (!p.ok) return p.state;
    const d = p.data;
    await withUser(ctx.userId, (db) => db.query(
      `update public.employees 
       set employee_number = $3, full_name = $4, job_title = $5, employment_type = $6, department_id = $7, phone = $8, email = $9, hired_on = $10
       where id = $1 and school_id = $2`,
      [d.id, ctx.schoolId, d.employee_number, d.full_name, d.job_title, d.employment_type, d.department_id ?? null, d.phone ?? null, d.email ?? null, d.hired_on ?? null]
    ));
    revalidatePath("/staff");
    return done("msg.saved");
  });
}