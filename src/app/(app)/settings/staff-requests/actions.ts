"use server";

import { revalidatePath } from "next/cache";
import { withUser } from "@/lib/db";
import { requireSchool } from "@/lib/context";
import { staffReviewErrorMessage, validateStaffReviewInput } from "@/lib/staff-onboarding";

export type StaffReviewState = { ok: boolean; message?: string };
const initialFailure = (message: string): StaffReviewState => ({ ok: false, message });

async function reviewStaffRequest(requestId: string, approve: boolean, reason?: string): Promise<StaffReviewState> {
  const ctx = await requireSchool("members.manage");
  const input = validateStaffReviewInput(requestId, reason);
  if (!input.ok) return input;
  try {
    await withUser(ctx.userId, (db) => db.query("select public.review_staff_registration($1, $2, $3)", [input.requestId, approve, input.reason]));
  } catch (error: unknown) {
    return { ok: false, message: staffReviewErrorMessage(error) };
  }
  revalidatePath("/settings/staff-requests");
  revalidatePath("/settings/members");
  if (approve) revalidatePath("/dashboard");
  return { ok: true };
}

// FormData-backed server actions preserve submission before hydration while
// useActionState returns only deliberately safe errors to the rendered form.
export async function approveStaffRequest(_previous: StaffReviewState, formData: FormData): Promise<StaffReviewState> {
  const requestId = formData.get("requestId");
  if (typeof requestId !== "string") return initialFailure("The staff request is invalid.");
  return reviewStaffRequest(requestId, true);
}

export async function rejectStaffRequest(_previous: StaffReviewState, formData: FormData): Promise<StaffReviewState> {
  const requestId = formData.get("requestId");
  const reason = formData.get("reason");
  if (typeof requestId !== "string" || typeof reason !== "string") return initialFailure("The staff request is invalid.");
  return reviewStaffRequest(requestId, false, reason);
}
