/**
 * Which privileged worker/operator functions may be executed by the application role.
 *
 * S2-052 — the bug this file exists to prevent
 * --------------------------------------------
 * verify-neon-runtime-acl.mts listed the app-executable privileged functions and then
 * *printed* them without ever failing on the list. Worse, it excluded the one permitted
 * function with a substring test on `oid::regprocedure::text`:
 *
 *     filter((row) => row.app_exec && !String(row.signature).startsWith("settle_verified_gateway_order"))
 *
 * `regprocedure::text` is schema-qualified only when `public` is not on the caller's
 * search_path. Measured:
 *
 *     search_path=(default)        -> "settle_verified_gateway_order(text)"         excluded
 *     search_path='$user', public  -> "settle_verified_gateway_order(text)"         excluded
 *     search_path='$user'          -> "public.settle_verified_gateway_order(text)"  NOT excluded
 *
 * So on a session whose search_path omits `public` — a plausible setting, and exactly what
 * a hardened tool might adopt — the permitted function lands in the "privileged functions
 * the app can execute" list. That is cosmetic on its own. The dangerous half was that
 * nothing enforced the list: granting a genuine worker entry point such as
 * run_reminder_generation() to `authenticated` still produced
 *
 *     "status": "verified", "findings": []
 *
 * An instrument that reports a false all-clear is worse than no instrument, because the
 * verdict is what Section 1 is closed on.
 *
 * The fix has two parts, both here so they can be tested without a database:
 *   1. match by `proname`, not by a rendered signature, so it cannot depend on search_path;
 *   2. treat every unexpected app-executable privileged function as a FINDING, not a field.
 */
export type PrivilegedFunctionRow = {
  proname: string;
  signature: string;
  app_exec: boolean;
};

/** The single privileged function the application role is *designed* to call. */
export const APP_EXECUTABLE_ALLOWED = new Set(["settle_verified_gateway_order"]);

export type PrivilegedFunctionAssessment = {
  /** Full list, for the record. Includes the permitted one; this is informational. */
  appExecutable: string[];
  /** Everything app-executable that is NOT on the allow-list. Must be empty. */
  unexpected: string[];
  findings: { code: string; detail?: string }[];
};

export function assessAppExecutablePrivilegedFunctions(
  rows: readonly PrivilegedFunctionRow[],
): PrivilegedFunctionAssessment {
  const appExecutable = rows.filter((row) => row.app_exec).map((row) => row.proname).sort();
  const unexpected = appExecutable.filter((name) => !APP_EXECUTABLE_ALLOWED.has(name));
  const findings = unexpected.map((name) => ({
    code: "privileged_function_app_executable",
    detail: name,
  }));
  return { appExecutable, unexpected, findings };
}
