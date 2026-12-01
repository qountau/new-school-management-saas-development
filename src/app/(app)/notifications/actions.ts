"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getCtx } from "@/lib/context";
import { withUser } from "@/lib/db";

/** Marks one or all notifications as read. The `id` of "all" clears everything. */
export async function markRead(formData: FormData): Promise<void> {
  const ctx = await getCtx();
  if (!ctx) redirect("/login");
  const id = String(formData.get("id") ?? "all");
  await withUser(ctx.userId, (db) =>
    id === "all"
      ? db.query("update public.notifications set read_at = now() where user_id = $1 and read_at is null", [ctx.userId])
      : db.query("update public.notifications set read_at = now() where user_id = $1 and id = $2 and read_at is null", [ctx.userId, id]));
  revalidatePath("/", "layout");
}

