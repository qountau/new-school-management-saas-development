"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { failed, parseForm, safe } from "@/lib/actions";
import { registerUser, startSession, usesSupabaseAuth, verifyLogin } from "@/lib/auth";
import { email, text } from "@/lib/validation";

const loginSchema = z.object({ email, password: text(1, 200) });

export async function login(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const p = parseForm(loginSchema, fd);
    if (!p.ok) return p.state;
    const userId = await verifyLogin(p.data.email, p.data.password);
    if (!userId) return failed("err.signIn"); // same message for unknown user, bad password and throttling
    await startSession(userId);
    redirect("/dashboard");
  });
}

const registerSchema = z.object({
  full_name: text(2, 120),
  email,
  password: z.string({ message: "v.required" }).min(8, { message: "v.password" }).max(200, { message: "v.tooLong" })
    .regex(/[A-Za-z]/, { message: "v.password" }).regex(/\d/, { message: "v.password" }),
  accept: z.literal("on", { message: "v.accept" }),
});

export async function register(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const p = parseForm(registerSchema, fd);
    if (!p.ok) return p.state;
    const userId = await registerUser({ email: p.data.email, password: p.data.password, fullName: p.data.full_name });
    if (!userId) return failed("err.emailTaken");
    await startSession(userId);
    // Portal access for parents is granted ONLY through a single-use invitation
    // link handed out by the school (see /claim). Never auto-link by email here:
    // registration alone must not unlock a child's records.
    // Supabase may require email confirmation and therefore may not issue a
    // session at sign-up; send the user to the verification-aware login screen.
    redirect(usesSupabaseAuth() ? "/login?verify=1" : "/join");
  });
}