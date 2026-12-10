import { NextResponse, type NextRequest } from "next/server";
import { authorizeCron } from "@/lib/cron/auth";
import { databaseTarget } from "@/lib/database-target";
import { deploymentFacts, inspectRuntimeConfiguration, REQUIRED_RUNTIME_VARIABLES } from "@/lib/config/issues";
import { describeBuild, describeVariable, DIAGNOSTIC_VARIABLES } from "@/lib/config/visibility";

/**
 * "What does this process actually see?"
 *
 * `/api/health` answers whether the deployment is usable. This answers the question every
 * configuration incident reaches next: is the variable I set in the dashboard the one this process
 * has in memory? They differ because an environment variable is frozen into a deployment, and
 * because a redeploy can rebuild the previous commit rather than the current branch head.
 *
 * ## Why the response is safe to paste in public
 *
 * No value is returned — not truncated, not hashed, not prefixed. For secret-bearing names, not
 * even the length. What IS returned is what an operator needs and cannot otherwise see: whether
 * the variable exists at all, whether it is whitespace-only, whether it carries a trailing newline
 * (the most common real cause, from copying a value out of a terminal), and for connection strings
 * the scheme, login role, whether a password is present, and the non-secret target fingerprint.
 *
 * ## Access
 *
 * Requires `CRON_SECRET` as a bearer token, because it reports the shape of the deployment's
 * configuration. With no `CRON_SECRET` set it answers 503 and discloses nothing — the same
 * fail-closed rule every `/api/cron/*` route follows. It is read-only: GET only, no writes, no
 * deploy, no repair.
 */

export const dynamic = "force-dynamic";

const fingerprintOf = (connectionString: string) => {
  try {
    return databaseTarget(connectionString).fingerprint;
  } catch {
    return undefined;
  }
};

export async function GET(request: NextRequest) {
  const auth = authorizeCron(request);
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.error },
      { status: auth.status, headers: { "Cache-Control": "no-store" } },
    );
  }

  const report = inspectRuntimeConfiguration();
  const variables = DIAGNOSTIC_VARIABLES.map((name) => describeVariable(name, process.env[name], fingerprintOf));

  // Which of the variables the application actually requires are absent or unusable, and why.
  const blocking = variables
    .filter((variable) => (REQUIRED_RUNTIME_VARIABLES as readonly string[]).includes(variable.name))
    .filter((variable) => !variable.usable)
    .map((variable) => ({
      name: variable.name,
      reason: variable.present ? "present_but_blank" : "absent",
    }));

  return NextResponse.json(
    {
      build: describeBuild(process.env),
      configuration: report.ready ? { ready: true } : { ready: false, issues: report.issues },
      blocking,
      variables,
      deployment: deploymentFacts(process.env),
      timestamp: new Date().toISOString(),
    },
    {
      status: report.ready ? 200 : 503,
      headers: { "Cache-Control": "no-store, max-age=0", "X-Robots-Tag": "noindex" },
    },
  );
}
