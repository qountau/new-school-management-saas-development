"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, failed, parseForm, safe } from "@/lib/actions";
import { requireSchool, requireUser } from "@/lib/context";
import { createHash, randomBytes } from "node:crypto";
import { one, withUser } from "@/lib/db";
import { createStudent, updateStudentStatus } from "@/dal/students";
import { need } from "@/dal/guard";
import { dateStr, email, optEmail, optPhone, optText, text, uuid } from "@/lib/validation";

const today = () => new Date().toISOString().slice(0, 10);
const RELATIONSHIPS = ["mother", "father", "guardian", "grandparent", "sibling", "other"] as const;

const studentSchema = z.object({
  first_name: text(1, 80),
  middle_name: optText(80),
  last_name: text(1, 80),
  gender: z.enum(["female", "male"], { message: "v.required" }),
  date_of_birth: dateStr.refine((v) => v <= today() && v > "1990-01-01", { message: "v.date" }),
  nationality: optText(60),
  address: optText(300),
  previous_school: optText(200),
  guardian_name: z.string().min(2, { message: "v.required" }).max(160, { message: "v.tooLong" }).optional(),
  guardian_phone: optPhone,
  guardian_email: optEmail,
  relationship: z.enum(RELATIONSHIPS).optional(),
  class_id: uuid.optional(),
  stream_id: uuid.optional(),
});

export async function createStudentAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("students.create");
    const p = parseForm(studentSchema, fd);
    if (!p.ok) return p.state;
    if (p.data.stream_id && !p.data.class_id)
      return { ok: false, errors: { class_id: "v.required" }, messageKey: "err.fixFields", ts: Date.now() };
    const id = await createStudent(ctx, p.data);
    revalidatePath("/students");
    redirect(`/students/${id}`);
  });
}

// 🟢 NEW: Edit Student Action
export async function editStudentAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("students.update");
    
    const editSchema = z.object({
      id: uuid,
      first_name: text(1, 80),
      middle_name: optText(80),
      last_name: text(1, 80),
      gender: z.enum(["female", "male"]),
      date_of_birth: dateStr,
      nationality: optText(60),
      address: optText(300),
      previous_school: optText(200),
    });

    const p = parseForm(editSchema, fd);
    if (!p.ok) return p.state;
    const d = p.data;

    await withUser(ctx.userId, (db) =>
      db.query("select public.update_student($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [d.id, d.first_name, d.middle_name ?? null, d.last_name, d.gender, d.date_of_birth, d.nationality ?? null, d.address ?? null, d.previous_school ?? null]));

    revalidatePath(`/students/${d.id}`);
    revalidatePath("/students");
    return done("msg.saved");
  });
}

const statusSchema = z.object({
  student_id: uuid,
  status: z.enum(["active", "suspended", "transferred", "graduated", "withdrawn", "archived"], { message: "v.required" }),
});

export async function changeStatusAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("students.archive");
    const p = parseForm(statusSchema, fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => updateStudentStatus(db, ctx.schoolId, p.data.student_id, p.data.status));
    revalidatePath(`/students/${p.data.student_id}`);
    return done("msg.saved");
  });
}

const guardianSchema = z.object({
  student_id: uuid,
  full_name: text(2, 160),
  phone: optPhone,
  email: optEmail,
  relationship: z.enum(RELATIONSHIPS, { message: "v.required" }),
});

export async function addGuardianAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("guardians.manage");
    const p = parseForm(guardianSchema, fd);
    if (!p.ok) return p.state;
    const d = p.data;
    await withUser(ctx.userId, async (db) => {
      const g = await one<{ id: string }>(
        db,
        "insert into public.guardians (school_id, full_name, phone, email) values ($1,$2,$3,$4) returning id",
        [ctx.schoolId, d.full_name, d.phone ?? null, d.email ?? null]
      );
      const hasPrimary = await one<{ n: number }>(
        db,
        "select count(*)::int as n from public.student_guardians where school_id = $1 and student_id = $2 and is_primary",
        [ctx.schoolId, d.student_id]
      );
      await db.query(
        "insert into public.student_guardians (school_id, student_id, guardian_id, relationship, is_primary) values ($1,$2,$3,$4,$5)",
        [ctx.schoolId, d.student_id, g!.id, d.relationship, (hasPrimary?.n ?? 0) === 0]
      );
    });
    revalidatePath(`/students/${d.student_id}`);
    return done("msg.saved");
  });
}

export async function editGuardianAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("guardians.manage");
    const studentId = fd.get("student_id") as string;

    const p = parseForm(z.object({
      guardian_id: uuid,
      full_name: text(2, 160),
      phone: optPhone,
      email: optEmail,
      occupation: optText(100),
      address: optText(300),
      relationship: z.enum(RELATIONSHIPS, { message: "v.required" }),
    }), fd);

    if (!p.ok) return p.state;

    await withUser(ctx.userId, async (db) => {
      await db.query("select public.update_guardian($1,$2,$3,$4,$5,$6)",
        [p.data.guardian_id, p.data.full_name, p.data.phone ?? null, p.data.email ?? null, p.data.occupation ?? null, p.data.address ?? null]);
      // relationship lives on the student–guardian link, not on the guardian row
      await db.query("select public.set_guardian_relationship($1,$2,$3)",
        [studentId, p.data.guardian_id, p.data.relationship]);
    });

    revalidatePath(`/students/${studentId}`);
    return done("msg.saved");
  });
}

const linkSchema = z.object({
  student_id: uuid,
  record_id: uuid,
  kind: z.enum(["guardian", "student"]),
  email,
});

export async function linkPortalAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool(["guardians.manage", "students.update"]);
    need(ctx, "members.manage");
    const p = parseForm(linkSchema, fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) =>
      db.query("select public.link_portal_account($1,$2,$3,$4)", [ctx.schoolId, p.data.kind, p.data.record_id, p.data.email])
    );
    revalidatePath(`/students/${p.data.student_id}`);
    return done("msg.linked");
  });
}

const enrollSchema = z.object({
  student_id: uuid,
  class_id: uuid,
  academic_year_id: uuid,
});

export async function enrollStudentAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("students.update");
    const p = parseForm(enrollSchema, fd);
    if (!p.ok) return p.state;

    let alreadyEnrolled = false;

    await withUser(ctx.userId, async (db) => {
      const existing = await one(
        db,
        "select id from public.student_enrollments where school_id = $1 and student_id = $2 and academic_year_id = $3",
        [ctx.schoolId, p.data.student_id, p.data.academic_year_id]
      );

      if (existing) {
        alreadyEnrolled = true;
        return; 
      }

      await db.query(
        "insert into public.student_enrollments (school_id, student_id, academic_year_id, class_id, stream_id) values ($1, $2, $3, $4, $5)",
        [ctx.schoolId, p.data.student_id, p.data.academic_year_id, p.data.class_id, null]
      );
    });

    if (alreadyEnrolled) {
      return { ok: false, message: "Student is already enrolled for this academic year.", ts: Date.now() };
    }

    revalidatePath(`/students/${p.data.student_id}`);
    return done("msg.saved");
  });
}

/** Raw token: 192 bits of entropy, shown to staff exactly once; only its SHA-256 hash is stored. */
const newInvitationToken = () => "gi_" + randomBytes(24).toString("hex");
const sha256hex = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");

export async function generateInvitationLinkAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("guardians.manage");
    const guardianId = fd.get("guardian_id") as string;
    const studentId = fd.get("student_id") as string;
    if (!uuid.safeParse(guardianId).success || !uuid.safeParse(studentId).success) return failed("err.invalid");

    const token = newInvitationToken();
    await withUser(ctx.userId, (db) =>
      db.query("select public.create_guardian_invitation($1,$2,$3,$4)", [guardianId, studentId, sha256hex(token), 14]));

    return { ok: true, message: token, ts: Date.now() };
  });
}

/** Staff revoke/restore a guardian's portal visibility for ONE child (all current and future RLS reads). */
export async function revokeGuardianAccessAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("guardians.manage");
    const p = parseForm(z.object({ student_id: uuid, guardian_id: uuid, active: z.enum(["true", "false"]) }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) =>
      db.query("select public.set_student_guardian_active($1,$2,$3)", [p.data.student_id, p.data.guardian_id, p.data.active === "true"]));
    revalidatePath(`/students/${p.data.student_id}`);
    return done("msg.saved");
  });
}

export async function claimInvitationAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireUser();
    const token = String(fd.get("token") ?? "").trim();
    if (token.length < 10 || token.length > 200) return failed("err.invalid");

    await withUser(ctx.userId, (db) =>
      db.query("select public.claim_guardian_invitation($1)", [sha256hex(token)]));

    revalidatePath("/dashboard");
    redirect("/dashboard");
  });
}
