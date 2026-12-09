/**
 * `npm run check:deploy` — the automated form of docs/operations/vercel-runtime.md step 5.
 *
 * Every case below is a real state this deployment has been observed in, or one step away from it:
 *
 *   CFG-16  the incident: the domain answered the platform's `404 DEPLOYMENT_NOT_FOUND` while the
 *           unique deployment URL worked. The deployment was READY and Production. Nothing in the
 *           build, the CI run or the Vercel dashboard said otherwise.
 *   CFG-17  the other incident: the deployment served, but every route answered the host's opaque
 *           500 because required configuration was absent.
 *
 * The classifier is pure, so these run without a server and cannot flake.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  classifyResponse,
  exitCodeFor,
  isStaleCache,
  parseArguments,
  resolveTargetUrl,
} from "../../scripts/check-deploy.mjs";

const json = (value) => ({ "content-type": "application/json", "cache-control": "no-store" });

test("CFG-16 a Vercel DEPLOYMENT_NOT_FOUND 404 fails with the platform cause, not 'app broken'", () => {
  // This is the exact page the owner photographed: Vercel's own 404, never reaching the app.
  const verdict = classifyResponse({
    status: 404,
    headers: { "content-type": "text/html" },
    body: "<html><body>404 DEPLOYMENT_NOT_FOUND</body></html>",
  });
  assert.equal(verdict.outcome, "fail");
  assert.equal(verdict.code, "deployment_not_found");
  assert.match(verdict.detail, /domain is not bound|branch/i);
  assert.equal(exitCodeFor(verdict, { allowDegraded: false }), 1);
});

test("CFG-17 an HTML 500 is a runtime failure, and says so instead of blaming the network", () => {
  const verdict = classifyResponse({
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
    body: "<html>A server error occurred</html>",
  });
  assert.equal(verdict.outcome, "fail");
  assert.equal(verdict.code, "runtime_error");
});

test("CFG-18 the configuration gate's 503 is recognised and its issues are surfaced", () => {
  const verdict = classifyResponse({
    status: 503,
    headers: json(),
    body: JSON.stringify({
      status: "unhealthy",
      reason: "required_configuration_missing",
      issues: [{ variable: "AUTH_DATABASE_URL", code: "missing", message: "AUTH_DATABASE_URL is not set." }],
    }),
  });
  assert.equal(verdict.outcome, "fail");
  // The gate's own reason is more useful than the generic "unhealthy", so it is surfaced.
  assert.equal(verdict.code, "required_configuration_missing");
  assert.deepEqual(verdict.failing, []);
});

test("CFG-19 a healthy deployment passes", () => {
  const verdict = classifyResponse({
    status: 200,
    headers: { ...json(), "x-health-status": "healthy" },
    body: JSON.stringify({ status: "healthy", checks: { application_database: { status: "ok" } } }),
  });
  assert.equal(verdict.outcome, "pass");
  assert.equal(verdict.healthStatus, "healthy");
  assert.equal(exitCodeFor(verdict, { allowDegraded: false }), 0);
});

test("CFG-20 degraded fails by default and passes only when explicitly allowed", () => {
  const verdict = classifyResponse({
    status: 200,
    headers: json(),
    body: JSON.stringify({ status: "degraded", checks: { cron_configuration: { status: "warning", code: "cron_secret_missing" } } }),
  });
  assert.equal(verdict.outcome, "degraded");
  assert.deepEqual(verdict.warning, ["cron_configuration:cron_secret_missing"]);
  assert.equal(exitCodeFor(verdict, { allowDegraded: false }), 1);
  assert.equal(exitCodeFor(verdict, { allowDegraded: true }), 0);
});

test("CFG-21 an unhealthy 503 names the failing checks from the endpoint itself", () => {
  const verdict = classifyResponse({
    status: 503,
    headers: json(),
    body: JSON.stringify({
      status: "unhealthy",
      checks: {
        application_database: { status: "ok" },
        authentication_database: { status: "error", code: "missing_tables" },
        database_target: { status: "error", code: "different_database" },
      },
    }),
  });
  assert.equal(verdict.outcome, "fail");
  assert.deepEqual(verdict.failing, ["authentication_database:missing_tables", "database_target:different_database"]);
});

test("CFG-22 Deployment Protection is reported as such, not as an application failure", () => {
  for (const status of [401, 403]) {
    const verdict = classifyResponse({ status, headers: { "content-type": "text/html" }, body: "" });
    assert.equal(verdict.code, "access_blocked", `status ${status}`);
    assert.match(verdict.detail, /Protection|SSO/);
  }
});

test("CFG-23 an HTML body where JSON is required is never a pass", () => {
  const verdict = classifyResponse({ status: 200, headers: { "content-type": "text/html" }, body: "<html>login</html>" });
  assert.equal(verdict.outcome, "fail");
  assert.equal(verdict.code, "not_json");
});

test("CFG-24 a cacheable health response is flagged — a shared cache can hide a later failure", () => {
  assert.equal(isStaleCache("public, max-age=60"), true);
  assert.equal(isStaleCache(""), true);
  assert.equal(isStaleCache("no-store"), false);
  assert.equal(isStaleCache("private, no-cache"), false);
});

test("CFG-25 the target must be explicitly absolute; a bare hostname is refused", () => {
  assert.deepEqual(resolveTargetUrl({ url: "new-school.example.com", appUrl: undefined, vercelUrl: undefined }), {
    ok: false,
    reason: "target_url_not_absolute",
  });
  assert.deepEqual(resolveTargetUrl({ url: undefined, appUrl: undefined, vercelUrl: undefined }), {
    ok: false,
    reason: "no_target_url",
  });
  assert.equal(resolveTargetUrl({ url: "https://host.example", appUrl: undefined, vercelUrl: undefined }).healthUrl, "https://host.example/api/health");
  // APP_URL wins over VERCEL_URL: VERCEL_URL is a preview hostname and would check the wrong build.
  assert.equal(
    resolveTargetUrl({ url: undefined, appUrl: "https://app.example", vercelUrl: "preview-abc.vercel.app" }).origin,
    "https://app.example",
  );
});

test("CFG-26 the CLI rejects unknown arguments rather than silently probing the wrong place", () => {
  assert.throws(() => parseArguments(["--nonsense"]), /unknown argument/);
  assert.throws(() => parseArguments(["--url"]), /needs a value/);
  assert.throws(() => parseArguments(["--timeout", "soon"]), /positive number/);
  assert.throws(() => parseArguments(["--retries", "-1"]), /zero or a positive integer/);
  assert.deepEqual(parseArguments(["--allow-degraded", "--json"]).allowDegraded, true);
});

test("CFG-27 the check stays read-only — it must never grow a repair path", () => {
  // Approved on the condition that it is safe against Production. A deploy, promote or write here
  // would make the safest routine check the most dangerous one.
  const source = readFileSync("scripts/check-deploy.mjs", "utf8");
  for (const method of ['"POST"', '"PUT"', '"PATCH"', '"DELETE"']) {
    assert.equal(source.includes(`method: ${method}`), false, `${method} is not read-only`);
  }
  assert.equal(source.includes("method: \"GET\""), true);
});
