"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { endSession } from "@/lib/auth";
import { getCtx } from "@/lib/context";
import { withUser } from "@/lib/db";
import { isLang } from "@/lib/i18n";

const cookieBase = {
  httpOnly: true,
  sameSite: "lax" as const,
  path: "/",
  maxAge: 60 * 60 * 24 * 365,
  secure: process.env.NODE_ENV === "production" && process.env.COOKIE_INSECURE !== "1",
};

export async function logout(): Promise<void> {
  await endSession();
  redirect("/login");
}

/** The cookie is only a hint: the school is accepted only if the database confirms an active membership. */
export async function switchSchool(formData: FormData): Promise<void> {
  const ctx = await getCtx();
  if (!ctx) redirect("/login");
  const id = String(formData.get("school_id") ?? "");
  const ok = ctx.schools.some((s) => s.schoolId === id && s.schoolStatus === "active" && s.membershipStatus === "active");
  if (ok) (await cookies()).set("school_hint", id, cookieBase);
  redirect("/dashboard");
}

export async function setLanguage(formData: FormData): Promise<void> {
  const lang = formData.get("lang");
  if (!isLang(lang)) return;
  (await cookies()).set("lang", lang, { ...cookieBase, httpOnly: false });
  const ctx = await getCtx();
  if (ctx) {
    await withUser(ctx.userId, (db) => db.query("update public.profiles set preferred_language = $1 where id = $2", [lang, ctx.userId]));
  }
  revalidatePath("/", "layout");
}

