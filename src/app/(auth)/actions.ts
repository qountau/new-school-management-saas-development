"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { failed, parseForm, safe } from "@/lib/actions";
import { registerUser, startSession, verifyLogin } from "@/lib/auth";
import { email, text } from "@/lib/validation";
import { passwordSchema } from "@/lib/password-policy";

const loginSchema = z.object({ email, password: text(1, 200) });

export async function login(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const p = parseForm(loginSchema, fd);
    if (!p.ok) return p.state;
    const userId = await verifyLogin(p.data.email, p.data.password);
    if (!userId) return failed("err.signIn"); // same message for unknown user, bad password and throttling
    if (userId === "mfa-required") redirect("/two-factor");
    await startSession(userId);
    redirect("/dashboard");
  });
}

const registerSchema = z.object({
  full_name: text(2, 120),
  email,
  password: passwordSchema,
  accept: z.literal("on", { message: "v.accept" }),
});

export async function register(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const p = parseForm(registerSchema, fd);
    if (!p.ok) return p.state;
    const result = await registerUser({ email: p.data.email, password: p.data.password, fullName: p.data.full_name });
    if (result.status === "delivery_failed") return { ok:false,message:"Registration could not deliver the verification email. Please try again later.",ts:Date.now() };
    if (result.status === "unavailable") return { ok:false,message:"Registration is temporarily unavailable. Please try again later.",ts:Date.now() };
    if(result.status==="created")await startSession(result.userId);
    // Duplicate and successful submissions intentionally share the same public outcome.
    // Portal access for parents is granted ONLY through a single-use invitation
    // link handed out by the school (see /claim). Registration never unlocks a
    // child's records. Better Auth requires verified email before sign-in.
    redirect("/login?verify=1");
  });
}