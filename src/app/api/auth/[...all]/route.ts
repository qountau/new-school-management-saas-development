import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "@/lib/better-auth";
import { throttledPasswordReset, throttledSignIn } from "@/lib/login-throttle";
import { passwordSchema } from "@/lib/password-policy";

export const runtime = "nodejs";

const handler = toNextJsHandler(auth);

/**
 * The password endpoint goes through the per-account throttle (S3-05).
 *
 * Better Auth's own limiter is `ip|path`, so rotating x-forwarded-for gave a fresh
 * bucket per attempt — measured 30/30 accepted before this. The throttle is keyed on
 * the account, so the address the client claims makes no difference.
 */
/**
 * The password policy must hold for EVERY path that sets a password, not just the
 * server actions. Better Auth itself only enforces a minimum length, so a direct
 * POST /sign-up/email or /reset-password accepted "alllettersonly" while the app's
 * own forms rejected it. Enforcing it here closes the boundary.
 */
const PASSWORD_PATHS = [/\/sign-up\/email$/, /\/reset-password$/];

async function enforcePasswordPolicy(request: Request): Promise<Response | null> {
  let body: { password?: unknown; newPassword?: unknown };
  try {
    body = await request.clone().json();
  } catch {
    return null;
  }
  const candidate = typeof body?.newPassword === "string" ? body.newPassword : body?.password;
  if (typeof candidate !== "string") return null;
  if (passwordSchema.safeParse(candidate).success) return null;
  return Response.json(
    { code: "PASSWORD_TOO_WEAK", message: "Password must be at least 10 characters and contain a letter and a number" },
    { status: 400, headers: { "cache-control": "no-store" } },
  );
}

export async function POST(request: Request) {
  let pathname = "";
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return handler.POST(request);
  }
  if (/\/sign-in\/email$/.test(pathname)) return throttledSignIn(request, handler.POST);
  if (/\/request-password-reset$/.test(pathname)) {
    return throttledPasswordReset(request, handler.POST);
  }
  if (PASSWORD_PATHS.some((re) => re.test(pathname))) {
    const rejected = await enforcePasswordPolicy(request);
    if (rejected) return rejected;
  }
  return handler.POST(request);
}

export const { GET, PATCH, PUT, DELETE } = handler;
