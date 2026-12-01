import { ZodError, type ZodType } from "zod";

/** Errors whose message is safe to show to the user. */
export class AppError extends Error {}

export type ActionState = {
  ok: boolean;
  message?: string;
  error?: string;
  redirectTo?: string;
  nonce: number;
} | null;

type Result = { message?: string; redirectTo?: string } | void;

export function pgCode(e: unknown): string | undefined {
  if (typeof e !== "object" || e === null) return undefined;
  const direct = (e as { code?: unknown }).code;
  if (typeof direct === "string") return direct;
  const cause = (e as { cause?: unknown }).cause;
  if (typeof cause === "object" && cause !== null) {
    const c = (cause as { code?: unknown }).code;
    if (typeof c === "string") return c;
  }
  return undefined;
}

/** Wraps a server action body: validates, catches, never leaks internals. */
export async function run(fn: () => Promise<Result>): Promise<ActionState> {
  const nonce = Date.now();
  try {
    const r = await fn();
    return { ok: true, nonce, ...(r ?? {}) };
  } catch (e) {
    if (e instanceof AppError) return { ok: false, error: e.message, nonce };
    if (e instanceof ZodError) {
      const issue = e.issues[0];
      return { ok: false, error: issue?.message ?? "Invalid input", nonce };
    }
    const code = pgCode(e);
    if (code === "23505") return { ok: false, error: "This record already exists.", nonce };
    if (code === "23503") return { ok: false, error: "A related record is missing or still in use.", nonce };
    if (code === "23514") return { ok: false, error: "The values provided are not allowed.", nonce };
    console.error("[action] failed:", e instanceof Error ? e.message : "unknown error");
    return { ok: false, error: "Something went wrong. Please try again.", nonce };
  }
}

export function parse<T>(schema: ZodType<T>, formData: FormData): T {
  const raw: Record<string, FormDataEntryValue> = {};
  for (const [k, v] of formData.entries()) if (!k.startsWith("$ACTION")) raw[k] = v;
  return schema.parse(raw);
}

