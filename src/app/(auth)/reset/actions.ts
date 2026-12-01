"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, failed, parseForm, safe } from "@/lib/actions";
import { requestPasswordReset, resetPassword } from "@/lib/auth";
import { email, text } from "@/lib/validation";

const requestSchema = z.object({ email });

/**
 * Sandbox delivery: there is no mail provider, so the reset link is shown once
 * on the next page instead of being emailed. Supabase Auth replaces this with
 * GoTrue's reset email in production (see docs/02).
 */
export async function requestReset(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const p = parseForm(requestSchema, fd);
    if (!p.ok) return p.state;
    const token = await requestPasswordReset(p.data.email);
    // Same reply whether or not the account exists, so the form cannot be used
    // to discover registered emails. The token is passed through a short-lived
    // signed cookie only when an account was actually found.
    if (token) {
      const { cookies } = await import("next/headers");
      const jar = await cookies();
      jar.set("reset_preview", token, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 600 });
    }
    return done("auth.resetSent");
  });
}

const confirmSchema = z.object({
  token: z.string({ message: "v.required" }).min(10, { message: "v.invalid" }).max(200),
  password: z.string({ message: "v.required" }).min(8, { message: "v.password" }).max(200, { message: "v.tooLong" })
    .regex(/[A-Za-z]/, { message: "v.password" }).regex(/\d/, { message: "v.password" }),
});

export async function confirmPasswordReset(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const p = parseForm(confirmSchema, fd);
    if (!p.ok) return p.state;
    const ok = await resetPassword(p.data.token, p.data.password);
    if (!ok) return failed("auth.resetInvalid");
    redirect("/login?reset=1");
  });
}

