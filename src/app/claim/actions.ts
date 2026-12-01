"use server";
import { redirect } from "next/navigation";
import { withUser } from "@/lib/db";
import { requireUser } from "@/lib/context";

export async function claimInvitationAction(formData: FormData) {
  const ctx = await requireUser();
  const token = formData.get("token") as string;

  try {
    await withUser(ctx.userId, (db) => 
      db.query("select public.claim_guardian_invitation($1)", [token])
    );
    redirect("/dashboard"); // Success!
  } catch (e: any) {
    return { error: e.message };
  }
}