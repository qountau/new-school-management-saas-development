"use server";

import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, failed, parseForm, safe } from "@/lib/actions";
import { changeOwnPassword } from "@/lib/auth";
import { passwordSchema } from "@/lib/password-policy";
import { text } from "@/lib/validation";

/**
 * In-app password change (Section 3: "password management ... work securely").
 *
 * Requires the CURRENT password, re-validated by Better Auth — a stolen session
 * cookie alone is not enough to take over the account's credentials. Every other
 * live session is revoked by the call in lib/auth.ts, so a second device that was
 * already signed in loses access. The changing session stays signed in: Better Auth
 * only revokes the OTHER sessions.
 *
 * The server action is not a security boundary on its own: the rules above live in
 * changeOwnPassword(), which talks to Better Auth. Hiding the form would change
 * nothing.
 */
const schema = z.object({
  current_password: text(1, 200),
  new_password: passwordSchema,
  confirm_password: text(1, 200),
});

export async function changePassword(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const p = parseForm(schema, fd);
    if (!p.ok) return p.state;
    if (p.data.new_password !== p.data.confirm_password) return failed("v.passwordMismatch");
    if (p.data.new_password === p.data.current_password) return failed("v.passwordSame");
    const result = await changeOwnPassword(p.data.current_password, p.data.new_password);
    if (result === "unauthenticated") return failed("err.sessionExpired");
    if (result === "wrong-current-password") return failed("v.currentPasswordWrong");
    if (result !== "changed") return failed("err.generic");
    return done("auth.passwordChanged");
  });
}
