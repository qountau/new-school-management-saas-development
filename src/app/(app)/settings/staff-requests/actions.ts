"use server";

import { revalidatePath } from "next/cache";
import { withUser } from "@/lib/db";
import { requireSchool } from "@/lib/context";

export async function approveStaffRequest(requestId: string): Promise<void> {
  const ctx = await requireSchool();
  
  // The database function `review_staff_registration` will throw an error if you aren't the owner.
  await withUser(ctx.userId, (db) =>
    db.query("select public.review_staff_registration($1, true, null)", [requestId])
  );
  
  revalidatePath("/settings/staff-requests");
  revalidatePath("/settings/members");
  revalidatePath("/dashboard");
}

export async function rejectStaffRequest(
  requestId: string,
  reason: string
): Promise<void> {
  const ctx = await requireSchool();
  
  await withUser(ctx.userId, (db) =>
    db.query("select public.review_staff_registration($1, false, $2)", [
      requestId,
      reason || null,
    ])
  );
  revalidatePath("/settings/staff-requests");
}