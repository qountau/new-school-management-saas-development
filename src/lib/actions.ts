import "server-only";
import { unstable_rethrow } from "next/navigation";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import type { Key } from "@/lib/i18n";

export const done = (messageKey: Key): ActionState => ({ ok: true, messageKey, ts: Date.now() });
export const failed = (messageKey: Key): ActionState => ({ ok: false, messageKey, ts: Date.now() });

/** Trim every value and treat empty strings as "not provided". */
export function formToObject(fd: FormData): Record<string, string | undefined> {
  const o: Record<string, string | undefined> = {};
  for (const [k, v] of fd.entries()) {
    if (typeof v !== "string" || k.startsWith("$ACTION")) continue;
    const t = v.trim();
    o[k] = t === "" ? undefined : t;
  }
  return o;
}

export function parseForm<S extends z.ZodType>(
  schema: S, fd: FormData,
): { ok: true; data: z.output<S> } | { ok: false; state: ActionState } {
  const res = schema.safeParse(formToObject(fd));
  if (res.success) return { ok: true, data: res.data };
  const errors: Record<string, string> = {};
  for (const issue of res.error.issues) {
    const field = String(issue.path[0] ?? "_");
    if (!errors[field]) errors[field] = issue.message.startsWith("v.") ? issue.message : "v.invalid";
  }
  return { ok: false, state: { ok: false, messageKey: "err.fixFields", errors, ts: Date.now() } };
}

type PgError = { code?: string; message?: string; constraint?: string };

/**
 * Turns a database error into a safe message. Messages raised deliberately by
 * our own SQL functions (errcodes 22023, 23514, 54000, 55000, P0002) are shown;
 * everything else is mapped to a generic key and only the error CODE is logged
 * (never row values, to keep personal data out of logs).
 */
export function dbError(e: unknown): ActionState {
  unstable_rethrow(e);
  const err = e as PgError;
  const msg = err.message ?? "";
  switch (err.code) {
    case "42501": return failed("err.forbidden");
    case "23505": return failed("err.duplicate");
    case "23503": return failed("err.reference");
    case "28000": return failed("err.signIn");
    case "22023": case "23514": case "54000": case "55000": case "P0002":
      if (!/violates|constraint/i.test(msg)) return { ok: false, message: msg, ts: Date.now() };
      return failed("err.invalid");
    default:
      console.error("[action] unexpected error", err.code ?? "no-code", err.constraint ?? "");
      return failed("err.generic");
  }
}

export async function safe(fn: () => Promise<ActionState>): Promise<ActionState> {
  try {
    return await fn();
  } catch (e) {
    return dbError(e);
  }
}

