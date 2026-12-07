import "server-only";
import { bearerMatches } from "@/lib/payments/bearer";

/**
 * Finding S5-14: one guard for every scheduled route.
 *
 * Before this, each of the ten cron routes opened with its own three lines:
 *
 *   const secret = process.env.CRON_SECRET;
 *   if (!secret) return NextResponse.json({ error: "..." }, { status: 503 });
 *   if (!bearerMatches(req.headers.get("authorization"), secret)) return 401;
 *
 * That is ten copies of a security decision, and they had already drifted in their messages. More
 * importantly none of them checked the secret's STRENGTH: `CRON_SECRET=abc` authenticated
 * `/api/cron/dispatch`, which runs the live retention purge. `BETTER_AUTH_SECRET` has had a
 * 32-character floor for a while; the credential that authorises deleting data did not.
 *
 * The floor is length only. A randomness property cannot be measured from the outside, and a
 * complexity rule would reject a 40-character random token for lacking a digit while accepting
 * `Welcome1!Welcome1!Welcome1!Welcome1!`. Long is the only thing that can be checked honestly.
 *
 * A short secret is treated as MISSING rather than wrong: the deployment is misconfigured, so the
 * honest answer is 503 (the operator must fix it) and not 401 (the caller was not allowed). That
 * also means a broken deployment fails closed rather than running with a guessable secret.
 *
 * Nothing here echoes the secret, its length, or which check failed.
 */
export const MIN_CRON_SECRET_LENGTH = 32;

export type CronAuth =
  | { ok: true }
  | { ok: false; status: 503 | 401; error: string; category: string };

export function authorizeCron(request: {
  headers: { get(name: string): string | null };
}): CronAuth {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return { ok: false, status: 503, error: "CRON_SECRET is not configured", category: "cron-secret-missing" };
  }
  if (secret.length < MIN_CRON_SECRET_LENGTH) {
    console.error("[cron] CRON_SECRET is too short to be a safe credential", {
      category: "cron-secret-weak",
      minimum: MIN_CRON_SECRET_LENGTH,
    });
    return {
      ok: false,
      status: 503,
      error: "CRON_SECRET is not configured correctly",
      category: "cron-secret-weak",
    };
  }
  if (!bearerMatches(request.headers.get("authorization"), secret)) {
    return { ok: false, status: 401, error: "Unauthorized", category: "cron-unauthorized" };
  }
  return { ok: true };
}
