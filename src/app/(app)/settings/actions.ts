"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, failed, parseForm, safe } from "@/lib/actions";
import { requireSchool } from "@/lib/context";
import { withUser } from "@/lib/db";
import { slugify } from "@/lib/slug";
import { bool, optEmail, optPhone, optText, text, uuid } from "@/lib/validation";

const profileSchema = z.object({
  name: text(2, 200), registration_number: optText(60), email: optEmail, phone: optPhone, region: optText(100), district: optText(100), address: optText(300),
});
export async function updateSchoolAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("settings.manage");
    const p = parseForm(profileSchema, fd);
    if (!p.ok) return p.state;
    const d = p.data;
    await withUser(ctx.userId, (db) =>
      db.query("select public.update_school_profile($1,$2,$3,$4,$5,$6,$7,$8)",
        [ctx.schoolId, d.name, d.registration_number ?? null, d.email ?? null, d.phone ?? null, d.region ?? null, d.district ?? null, d.address ?? null]));
    revalidatePath("/", "layout");
    return done("msg.saved");
  });
}

const regionalSchema = z.object({
  default_language: z.enum(["en", "sw"], { message: "v.required" }),
  date_format: z.enum(["dd/MM/yyyy", "MM/dd/yyyy", "yyyy-MM-dd", "d MMM yyyy"], { message: "v.required" }),
  admission_number_prefix: z.string({ message: "v.required" }).regex(/^[A-Z0-9]{2,8}$/, { message: "v.prefix" }),
  student_portal_enabled: bool,
});
export async function updateSettingsAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("settings.manage");
    const p = parseForm(regionalSchema, fd);
    if (!p.ok) return p.state;
    const d = p.data;
    await withUser(ctx.userId, (db) =>
      db.query("select public.update_school_settings($1,$2,$3,$4,$5)",
        [ctx.schoolId, d.default_language, d.date_format, d.admission_number_prefix, d.student_portal_enabled]));
    revalidatePath("/", "layout");
    return done("msg.saved");
  });
}

export async function createCampusAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("settings.manage");
    const p = parseForm(z.object({ name: text(2, 120), code: optText(20), address: optText(300) }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) =>
      db.query("select public.add_campus($1,$2,$3,$4)", [ctx.schoolId, p.data.name, p.data.code ?? null, p.data.address ?? null]));
    revalidatePath("/settings");
    return done("msg.saved");
  });
}

export async function inviteMemberAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("members.manage");
    const p = parseForm(z.object({ email: z.string({ message: "v.required" }).regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, { message: "v.email" }), role_id: uuid }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => db.query("select public.add_school_member($1,$2,$3)", [ctx.schoolId, p.data.email, p.data.role_id]));
    revalidatePath("/settings/members");
    return done("set.memberAdded");
  });
}

export async function setMemberStatusAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("members.manage");
    const p = parseForm(z.object({ membership_id: uuid, status: z.enum(["active", "suspended", "removed"]) }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => db.query("select public.set_membership_status($1,$2)", [p.data.membership_id, p.data.status]));
    revalidatePath("/settings/members");
    return done("msg.saved");
  });
}

export async function createRoleAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("roles.manage");
    const p = parseForm(z.object({ name: text(2, 80), description: optText(300) }), fd);
    if (!p.ok) return p.state;
    const permIds = fd.getAll("permissions").map(String).filter((v) => uuid.safeParse(v).success);
    const key = slugify(p.data.name).replace(/-/g, "_");
    if (key.length < 2 || key === "school_owner") return failed("err.invalid");
    // Inserts run as the user: RLS + the anti-escalation trigger reject permissions the user does not hold.
    await withUser(ctx.userId, async (db) => {
      const r = await db.query<{ id: string }>("insert into public.roles (school_id, key, name, description) values ($1,$2,$3,$4) returning id", [ctx.schoolId, key, p.data.name, p.data.description ?? null]);
      for (const pid of permIds) {
        await db.query("insert into public.role_permissions (school_id, role_id, permission_id) values ($1,$2,$3)", [ctx.schoolId, r.rows[0]!.id, pid]);
      }
    });
    revalidatePath("/settings/members");
    return done("msg.saved");
  });
}

// Dynamic role change & HR sync. The database function enforces members.manage,
// anti-escalation (can_assign_role for both taking and giving roles) and the
// last-owner rule; the HR record is created/reactivated for staff roles and
// terminated otherwise.
export async function changeMemberRoleAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("members.manage");
    const p = parseForm(z.object({ membership_id: uuid, role_id: uuid }), fd);
    if (!p.ok) return p.state;

    await withUser(ctx.userId, (db) =>
      db.query("select public.change_member_role($1,$2)", [p.data.membership_id, p.data.role_id]));

    revalidatePath("/settings/members");
    revalidatePath("/staff");
    return done("msg.saved");
  });
}

// Remove a member from THIS school. Deliberately not a delete: the membership is
// marked 'removed' (access ends immediately), role rows are removed and their HR
// record is terminated, while payments, invoices, attendance, audit logs and the
// user account itself stay intact. Payments history is evidence — removing a
// bursar must never erase the books. Cannot remove yourself, the last owner,
// or (unless you are an owner) another owner. Use "Suspend" instead if the
// member has financial history you want to keep in view.
export async function removeMemberAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("members.manage");
    const p = parseForm(z.object({ membership_id: uuid }), fd);
    if (!p.ok) return p.state;

    await withUser(ctx.userId, (db) =>
      db.query("select public.remove_member($1)", [p.data.membership_id]));

    revalidatePath("/settings/members");
    revalidatePath("/staff");
    return done("msg.saved");
  });
}

/**
 * Rotate the staff invite code. The code is a capability: it is shared with
 * staff by definition, so a leak has to be revocable. Before cycle R8 there was
 * no way to invalidate one.
 */
export async function rotateInviteCodeAction(): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("settings.manage");
    await withUser(ctx.userId, (db) => db.query("select public.rotate_school_invite_code($1)", [ctx.schoolId]));
    revalidatePath("/settings");
    return done("msg.saved");
  });
}
