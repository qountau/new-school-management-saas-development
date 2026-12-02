"use server";

import { revalidatePath } from "next/cache";
import { withUser } from "@/lib/db";
import { requireSchool } from "@/lib/context";
import { staffReviewErrorMessage, validateStaffReviewInput } from "@/lib/staff-onboarding";

export type StaffReviewState = { ok: boolean; message?: string };

export async function approveStaffRequest(requestId: string): Promise<StaffReviewState> {
  const ctx = await requireSchool("members.manage");
  const input = validateStaffReviewInput(requestId);
  if (!input.ok) return input;
  try {
    await withUser(ctx.userId, (db) => db.query("select public.review_staff_registration($1, true, null)", [input.requestId]));
  } catch (error: unknown) {
    return { ok: false, message: staffReviewErrorMessage(error) };
  }
  revalidatePath("/settings/staff-requests");
  revalidatePath("/settings/members");
  revalidatePath("/dashboard");
  return { ok: true };
}

export async function rejectStaffRequest(requestId: string, reason: string): Promise<StaffReviewState> {
  const ctx = await requireSchool("members.manage");
  const input = validateStaffReviewInput(requestId, reason);
  if (!input.ok) return input;
  try {
    await withUser(ctx.userId, (db) => db.query("select public.review_staff_registration($1, false, $2)", [input.requestId, input.reason]));
  } catch (error: unknown) {
    return { ok: false, message: staffReviewErrorMessage(error) };
  }
  revalidatePath("/settings/staff-requests");
  revalidatePath("/settings/members");
  return { ok: true };
}
