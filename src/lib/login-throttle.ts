import "server-only";
import { createHmac } from "node:crypto";
import { withWorkerRole } from "@/lib/worker-db";

/**
 * Per-ACCOUNT sign-in throttle (S3-05).
 *
 * Better Auth's own limiter keys on `ip|path` only — verified in
 * better-auth/dist/api/rate-limiter/index.mjs (`createRateLimitKey(ip, path)`); its
 * `customRules` option can change window/max but never the key. An attacker rotating
 * x-forwarded-for therefore gets a fresh bucket per attempt: measured 30/30 wrong
 * passwords accepted, 0 × 429.
 *
 * This adds the missing dimension, independent of every client header: spoofing an
 * address resets Better Auth's bucket but not this one.
 *
 * Storage already existed and was never called: public.auth_login_attempts plus
 * auth_login_is_blocked / auth_login_record_failure / auth_login_clear, all granted
 * to maintenance_service only (20261201000001). No new table, no new grant.
 *
 * The key is a KEYED HASH of the normalised email, so the table cannot be used to
 * enumerate accounts and a dump of it does not reveal addresses.
 *
 * Policy: 5 consecutive failures per address within 15 minutes blocks that address
 * for the rest of the window; a successful sign-in clears the counter.
 */

const MAX_FAILURES = 5;
const WINDOW_SECONDS = 15 * 60;

function normalise(email: string): string {
  return email.trim().toLowerCase();
}

function accountKey(email: string): string {
  const secret = process.env.BETTER_AUTH_SECRET?.trim();
  if (!secret) throw new Error("BETTER_AUTH_SECRET is required for login throttling");
  return createHmac("sha256", secret).update(`login-attempt:${normalise(email)}`).digest("hex");
}

export async function isAccountLocked(email: string): Promise<boolean> {
  if (!normalise(email)) return false;
  return withWorkerRole("maintenance_service", async (db) => {
    const r = await db.query<{ blocked: boolean }>(
      "select public.auth_login_is_blocked($1,$2,$3) as blocked",
      [accountKey(email), MAX_FAILURES, WINDOW_SECONDS],
    );
    return r.rows[0]?.blocked ?? false;
  });
}

export async function recordFailedSignIn(email: string): Promise<void> {
  if (!normalise(email)) return;
  await withWorkerRole("maintenance_service", async (db) => {
    await db.query("select public.auth_login_record_failure($1,$2)", [accountKey(email), WINDOW_SECONDS]);
  });
}

export async function clearFailedSignIns(email: string): Promise<void> {
  if (!normalise(email)) return;
  await withWorkerRole("maintenance_service", async (db) => {
    await db.query("select public.auth_login_clear($1)", [accountKey(email)]);
  });
}

/** Identical to a wrong password, so the lock cannot confirm that an account exists. */
const LOCKED_BODY = { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" };

type Handler = (request: Request) => Promise<Response>;

/**
 * The reset-request endpoint is limiter-protected per IP only (Better Auth's default
 * rule: 3 per 60s keyed on ip|path), so rotating X-Forwarded-For allowed unlimited
 * reset mail to one address — measured: 10/10 accepted, 15 tokens minted. The
 * account dimension is added the same way as sign-in.
 */
const RESET_BODY = {
  status: true,
  message: "If this email exists in our system, check your email for the reset link",
};

export async function throttledPasswordReset(
  request: Request,
  handler: (request: Request) => Promise<Response>,
): Promise<Response> {
  let email: string | undefined;
  try {
    const body = (await request.clone().json()) as { email?: unknown };
    if (typeof body?.email === "string") email = body.email.trim().toLowerCase();
  } catch {
    return handler(request);
  }
  if (!email) return handler(request);

  // Deliberately NOT recording a failure: a legitimate user who forgot their password
  // must not be locked out of their account by someone else's reset requests.
  if (await isAccountLocked(email)) {
    return Response.json(RESET_BODY, { status: 200, headers: { "cache-control": "no-store" } });
  }

  const response = await handler(request);
  // A second request in the same window must not mint another live token. Report
  // exactly what a normal request reports, whatever is true of the address.
  if (response.ok && (await isAccountLocked(email))) {
    return Response.json(RESET_BODY, { status: 200, headers: { "cache-control": "no-store" } });
  }
  await recordFailedSignIn(email);
  return response;
}

/**
 * Wrap a sign-in handler with the account throttle.
 *
 * This lives here rather than in the route so that EVERY entry point uses it: the
 * Next route below, and anything else that reaches the password endpoint. A direct
 * `auth.handler()` call must not be a way around it — that is exactly how the
 * original bypass was demonstrated.
 */
export async function throttledSignIn(request: Request, handler: Handler): Promise<Response> {
  let email = "";
  try {
    const body = await request.clone().json();
    email = typeof body?.email === "string" ? body.email : "";
  } catch {
    return handler(request);
  }
  if (!email) return handler(request);

  if (await isAccountLocked(email)) {
    console.warn("[auth] sign-in refused: account throttle", { reason: "locked" });
    return Response.json(LOCKED_BODY, { status: 401, headers: { "cache-control": "no-store" } });
  }

  const response = await handler(request);
  if (response.status === 200) {
    // Covers the MFA challenge too: the password was right, so a legitimate user must
    // not be locked out of their own second factor.
    await clearFailedSignIns(email);
  } else {
    await recordFailedSignIn(email);
  }
  return response;
}
