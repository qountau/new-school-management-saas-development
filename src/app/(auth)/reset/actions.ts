"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, failed, parseForm, safe } from "@/lib/actions";
import { requestPasswordReset, resetPassword } from "@/lib/auth";
import { email } from "@/lib/validation";
import { passwordSchema } from "@/lib/password-policy";

const requestSchema = z.object({ email });

/** Always returns the same response; Better Auth sends the one-time link by email. */
export async function requestReset(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const p = parseForm(requestSchema, fd);
    if (!p.ok) return p.state;
    // FINDING S5-12: this used to be `if (delivery.delivery === "failed") return failed(...)`.
    //
    // Better Auth only asks the mailer to send when the address has an account, so a send failure
    // only ever happened for REAL accounts. Telling those callers "something went wrong" while
    // telling everyone else the neutral success message made the form an account-existence
    // oracle — and made it fire precisely during a mail outage, when an attacker has the least
    // competition for rate-limited SMTP capacity and nobody is watching.
    //
    // The answer now depends on the request, not on the delivery outcome. The outcome is logged
    // as a bounded category by requestPasswordReset for the operator to act on. The caller learns
    // nothing about which case they were in, which is the same property the success message was
    // already claiming.
    await requestPasswordReset(p.data.email);
    return done("auth.resetSent");
  });
}

const confirmSchema = z.object({
  token: z.string({ message: "v.required" }).min(10, { message: "v.invalid" }).max(200),
  password: passwordSchema,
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

