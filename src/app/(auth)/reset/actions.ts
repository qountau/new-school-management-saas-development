"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, failed, parseForm, safe } from "@/lib/actions";
import { requestPasswordReset, resetPassword } from "@/lib/auth";
import { email, text } from "@/lib/validation";

const requestSchema = z.object({ email });

/** Always returns the same response; Better Auth sends the one-time link by email. */
export async function requestReset(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const p = parseForm(requestSchema, fd);
    if (!p.ok) return p.state;
    await requestPasswordReset(p.data.email);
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

