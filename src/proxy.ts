import { NextResponse, type NextRequest } from "next/server";
import { deploymentFacts, inspectRuntimeConfiguration, type ConfigIssue } from "@/lib/config/issues";
import { renderConfigurationDocument } from "@/lib/config/page";

/**
 * Configuration gate.
 *
 * `src/db/*` and `src/lib/better-auth.ts` throw while their modules are evaluated when required
 * configuration is absent. That is fail-closed and correct, but a module-evaluation throw happens
 * before any React component exists, so `error.tsx` and `global-error.tsx` cannot catch it: the
 * request dies in the framework and the host shows its own error page. On Vercel that is "A server
 * error occurred. Reload to try again." plus an `ERROR <digits>` digest, which names no variable and
 * sends whoever is on call looking for an application bug that does not exist.
 *
 * This runs earlier still — before the page or route module is evaluated — and answers with the
 * same information in legible form. It is the only layer that can, because it is the only one that
 * executes before the throwing imports.
 *
 * Why `proxy.ts` and not `middleware.ts`: Next.js 16 renamed the convention. A `runtime` key is a
 * build error there — proxy always runs on the Node.js runtime, which is what makes a non-trivial
 * import graph like the one below legal.
 *
 * What this file does NOT do, because the previous version of it made a promise worth keeping: it
 * performs no authentication, refreshes no session and cannot grant or deny a role. Better Auth
 * validates a session at every authorization boundary, so there is nothing to refresh. The only
 * decision here is "is this deployment configured at all", and when it is, this returns
 * `NextResponse.next()` and the app behaves exactly as before.
 *
 * Why this cannot become an outage of its own:
 *   - it is pure environment inspection: no network, no database, no filesystem;
 *   - when configuration is complete it returns `NextResponse.next()` and does nothing else;
 *   - `/api/health` is excluded, so the endpoint that exists to explain a broken deployment is
 *     never gated behind it. A gate that also blocked the diagnostic would hide the very evidence
 *     an operator needs.
 */
export function proxy(request: NextRequest) {
  // An API client asking for JSON must never be answered with an HTML page: that would turn a
  // configuration failure into a parse error that looks like a bug in the client.
  const wantsJson = request.headers.get("accept")?.includes("application/json") ?? false;

  const report = inspectRuntimeConfiguration();
  if (report.ready) return NextResponse.next();

  logOnce(report.issues);
  return wantsJson ? jsonResponse(report.issues) : pageResponse(report.issues);
}

export const config = {
  /**
   * Static assets and the health check bypass the gate; every page request passes through it.
   *
   * The extension exclusion predates this gate: the file used to be a documented no-op, and its
   * matcher kept images and other static files out of the request path. That is preserved here.
   * `/api/health` is excluded for a different reason — see the note in the header above.
   *
   * Next.js 16 changed the convention name but not the semantics: with a matcher the regex is
   * anchored, so the pattern must consume the WHOLE path. The bare `/path*` form (as opposed to
   * the documented `/path/:path*`) would compile to `^/path*$` and silently match nothing.
   */
  matcher: [
    "/((?!api/health(?:$|/)|_next/static|_next/image|favicon\\.ico|icons/|robots\\.txt|sitemap\\.xml|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|txt|css|js|map|woff2?)$).*)",
  ],
};

const RETRY_AFTER_SECONDS = 60;

function pageResponse(issues: readonly ConfigIssue[]) {
  const html = renderConfigurationDocument(issues, deploymentFacts());
  return new NextResponse(html, {
    status: 503,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // Not `no-store` alone: a shared cache must never keep this page and serve it after the
      // configuration has been corrected.
      "Cache-Control": "no-store, max-age=0",
      "Retry-After": String(RETRY_AFTER_SECONDS),
      // The rest of the application sets these in next.config; a response built by hand does not
      // inherit them, and this would otherwise be the one unhardened response on the deployment.
      // The policy is stricter than the application's on purpose: this page has no script, no
      // network calls, is never framed and never submits a form.
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "X-Config-Status": "missing",
    },
  });
}

function jsonResponse(issues: readonly ConfigIssue[]) {
  return NextResponse.json(
    {
      status: "unhealthy",
      reason: "required_configuration_missing",
      // Codes and variable names only. Never a value.
      issues: issues.map(({ variable, code, message }) => ({ variable, code, message })),
    },
    {
      status: 503,
      headers: {
        "Cache-Control": "no-store, max-age=0",
        "Retry-After": String(RETRY_AFTER_SECONDS),
        "X-Config-Status": "missing",
      },
    },
  );
}

/**
 * The proxy runs on every request of a cold instance, and a missing variable fails every one of
 * them. One line per distinct problem per process keeps the Vercel log readable and still makes the
 * cause the first thing an operator sees.
 */
const logged = new Set<string>();
function logOnce(issues: readonly ConfigIssue[]) {
  for (const issue of issues) {
    const key = `${issue.variable}:${issue.code}`;
    if (logged.has(key)) continue;
    logged.add(key);
    console.error("[config] deployment is not configured", { variable: issue.variable, code: issue.code });
  }
}
