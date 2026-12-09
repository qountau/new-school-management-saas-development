#!/usr/bin/env node
/**
 * Post-deploy acceptance for a live URL.
 *
 * `docs/operations/vercel-runtime.md` step 5 has always required fetching `/api/health` through the
 * intended alias. It was a manual step, and a manual step is what let a deployment sit in
 * Production behind a domain that served nothing: the build was green, the deployment said READY,
 * and nobody asked the hostname a question.
 *
 * This asks it, and refuses to be reassuring about the answer.
 *
 * DELIBERATELY READ-ONLY. It issues GET requests and nothing else: no deploy, no promotion, no
 * migration, no write of any kind. That is what makes it safe to run against Production, and it is
 * the condition on which it was approved. Do not add a repair path.
 *
 * WHAT IT CATCHES that "is the deployment READY" does not:
 *   - the domain is unbound, or bound to a different deployment (`DEPLOYMENT_NOT_FOUND`);
 *   - a password/SSO wall in front of Production (a 401/302 with an HTML body);
 *   - a configuration failure, which returns 503 with the reason in the JSON;
 *   - a runtime failure, which returns 500 with HTML;
 *   - a stale shared cache serving an older answer (reported as a warning, since only the operator
 *     can see the CDN, but a health response must never be cached).
 *
 * Usage:
 *   npm run check:deploy                                  # probes the Production URL from .env
 *   npm run check:deploy -- --url https://host            # probes an explicit URL
 *   npm run check:deploy -- --allow-degraded              # warnings tolerated, hard failures not
 *   npm run check:deploy -- --json                        # machine output for CI
 *   npm run check:deploy -- --timeout 15000 --retries 3
 *
 * Exit codes: 0 healthy (or degraded with --allow-degraded), 1 the deployment failed a check,
 * 2 the check could not run (bad arguments, no URL).
 *
 * Secrets: it prints the sanitized `checks` object the endpoint already returns, truncated, and
 * never prints a header, cookie or URL credential.
 */

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRIES = 2;
const RETRY_DELAY_MS = 3_000;
const HEALTH_PATH = "/api/health";
const MAX_CHECKS_SHOWN = 12;

export function parseArguments(argv) {
  const options = { url: null, allowDegraded: false, json: false, timeout: DEFAULT_TIMEOUT_MS, retries: DEFAULT_RETRIES, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${argument} needs a value`);
      index += 1;
      return next;
    };
    if (argument === "--url") options.url = value();
    else if (argument === "--allow-degraded") options.allowDegraded = true;
    else if (argument === "--json") options.json = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--timeout") options.timeout = Number(value());
    else if (argument === "--retries") options.retries = Number(value());
    else throw new Error(`unknown argument: ${argument}`);
  }
  if (!Number.isFinite(options.timeout) || options.timeout <= 0) throw new Error("--timeout must be a positive number of milliseconds");
  if (!Number.isInteger(options.retries) || options.retries < 0) throw new Error("--retries must be zero or a positive integer");
  return options;
}

/** The single source of the URL decision, so tests can exercise it without a network. */
export function resolveTargetUrl({ url, appUrl, vercelUrl }) {
  const raw = url ?? appUrl ?? (vercelUrl ? `https://${vercelUrl}` : undefined);
  if (!raw) return { ok: false, reason: "no_target_url" };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: "target_url_not_absolute" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return { ok: false, reason: "target_url_bad_protocol" };
  // A preview URL carries a deployment-specific hostname; production must be the alias.
  return { ok: true, origin: parsed.origin, healthUrl: new URL(HEALTH_PATH, parsed.origin).toString() };
}

/**
 * Classify one response. Pure: it takes the status, headers and body, and returns a verdict.
 * Keeping this separate is what lets the tests cover every failure mode without a server.
 */
export function classifyResponse({ status, headers, body }) {
  const contentType = (headers["content-type"] ?? "").toLowerCase();
  const isJson = contentType.includes("application/json");
  const healthStatus = headers["x-health-status"] ?? null;
  const cacheControl = headers["cache-control"] ?? "";

  if (status === 404) {
    return {
      outcome: "fail",
      code: "deployment_not_found",
      detail: "The host answered 404 for /api/health. On Vercel this is the platform 404: either the domain is not bound to a deployment, or it is bound to a branch with no live deployment. No application code ran.",
    };
  }
  if (status === 401 || status === 403) {
    return {
      outcome: "fail",
      code: "access_blocked",
      detail: `The deployment answered ${status}. Vercel Deployment Protection or SSO is intercepting requests, so this check cannot see the application.`,
    };
  }
  if (status >= 500 && !isJson) {
    return {
      outcome: "fail",
      code: "runtime_error",
      detail: `The deployment answered ${status} with ${contentType || "no content type"}, not JSON. Configuration failures are reported as 503 with JSON by the configuration gate; an HTML 500 means a module evaluation or render failure. Read Vercel → Deployments → Runtime Logs.`,
    };
  }
  if (!isJson) {
    return { outcome: "fail", code: "not_json", detail: `Expected JSON from ${HEALTH_PATH} but received ${contentType || "no content type"}. This is probably an error page or a login redirect.` };
  }

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { outcome: "fail", code: "unparseable_json", detail: "The body declared JSON but did not parse." };
  }

  const checks = parsed.checks && typeof parsed.checks === "object" ? parsed.checks : {};
  const failing = Object.entries(checks).filter(([, check]) => check?.status === "error").map(([name, check]) => `${name}:${check.code ?? "error"}`);
  const warning = Object.entries(checks).filter(([, check]) => check?.status === "warning").map(([name, check]) => `${name}:${check.code ?? "warning"}`);

  if (parsed.status === "healthy") {
    return { outcome: "pass", code: "healthy", healthStatus, failing, warning, checks, cached: isStaleCache(cacheControl) };
  }
  if (parsed.status === "degraded") {
    return { outcome: "degraded", code: "degraded", healthStatus, failing, warning, checks, cached: isStaleCache(cacheControl) };
  }
  // unhealthy — the endpoint names its own reasons, which is the point of it.
  return { outcome: "fail", code: parsed.reason ?? "unhealthy", healthStatus, failing, warning, checks, cached: isStaleCache(cacheControl) };
}

/** A readiness answer must never be cacheable; a shared cache would hide a later failure. */
export function isStaleCache(cacheControl) {
  return !/no-store|no-cache|must-revalidate|private/i.test(cacheControl ?? "");
}

async function probe(target, { timeout, retries }) {
  let last;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    const signal = AbortSignal.timeout(timeout);
    try {
      const response = await fetch(target.healthUrl, {
        method: "GET",
        redirect: "manual",
        cache: "no-store",
        signal,
        headers: { accept: "application/json", "cache-control": "no-cache" },
      });
      const headers = {};
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      // A redirect is never a pass: it means the hostname serves something other than this build.
      if (response.status >= 300 && response.status < 400) {
        last = { outcome: "fail", code: "redirected", detail: `The deployment redirected to ${redact(headers.location)}. Health must be answered directly.` };
        continue;
      }
      const body = await response.text();
      last = classifyResponse({ status: response.status, headers, body });
      // Do not retry an answer that is a real answer. Retry only transport-level problems.
      return last;
    } catch (error) {
      const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
      last = {
        outcome: "fail",
        code: timedOut ? "timeout" : "network_error",
        detail: timedOut ? `No answer within ${timeout}ms.` : `The request did not complete: ${error?.cause?.code ?? error?.code ?? error?.name ?? "unknown"}.`,
      };
    }
  }
  return last;
}

/** Never print a full location header: it can carry a query string or a token. */
function redact(location) {
  if (!location) return "(no location header)";
  try {
    const url = new URL(location);
    return url.origin + url.pathname;
  } catch {
    return "(unparseable location header)";
  }
}

const HELP = `Usage: npm run check:deploy -- [options]

  --url <origin>       URL to check (default: APP_URL)
  --allow-degraded     treat "degraded" as success; hard failures still fail
  --json               machine-readable output
  --timeout <ms>       per-request timeout (default ${DEFAULT_TIMEOUT_MS})
  --retries <n>        retries for transport failures only (default ${DEFAULT_RETRIES})
  --help               this message

Read-only: it only issues GET requests. It never deploys, promotes or migrates.
Exit codes: 0 pass, 1 check failed, 2 could not run.`;

function report(result, options, target) {
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ target: target.origin, ...result, exit: exitCodeFor(result, options) }, null, 2)}\n`);
    return;
  }
  const label = { pass: "PASS", degraded: "DEGRADED", fail: "FAIL" }[result.outcome] ?? "FAIL";
  const lines = [`${label}  ${target.origin}${HEALTH_PATH}`];
  if (result.code) lines.push(`      code      ${result.code}`);
  if (result.healthStatus) lines.push(`      status    ${result.healthStatus}`);
  if (result.detail) lines.push(`      detail    ${result.detail}`);
  if (result.failing?.length) lines.push(`      failing   ${result.failing.slice(0, MAX_CHECKS_SHOWN).join(", ")}`);
  if (result.warning?.length) lines.push(`      warnings  ${result.warning.slice(0, MAX_CHECKS_SHOWN).join(", ")}`);
  if (result.cached) lines.push("      warning   the response is cacheable; a shared cache could hide a later failure");
  process.stdout.write(`${lines.join("\n")}\n`);
}

export function exitCodeFor(result, options) {
  if (result.outcome === "pass") return 0;
  if (result.outcome === "degraded") return options.allowDegraded ? 0 : 1;
  return 1;
}

async function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`check:deploy: ${error.message}\n\n${HELP}\n`);
    process.exit(2);
  }
  if (options.help) {
    process.stdout.write(`${HELP}\n`);
    process.exit(0);
  }

  const target = resolveTargetUrl({
    url: options.url,
    appUrl: process.env.APP_URL?.trim(),
    vercelUrl: process.env.VERCEL_URL?.trim(),
  });
  if (!target.ok) {
    process.stderr.write(
      `check:deploy: cannot determine a URL (${target.reason}).\n` +
        "Pass --url, or set APP_URL. Note that VERCEL_URL is a preview hostname, so it is only used as a last resort.\n",
    );
    process.exit(2);
  }

  const result = await probe(target, options);
  report(result, options, target);
  process.exit(exitCodeFor(result, options));
}

// Importable by the test suite without running the CLI.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((error) => {
    process.stderr.write(`check:deploy: unexpected failure: ${error?.message ?? error}\n`);
    process.exit(2);
  });
}
