/**
 * The "deployment is not configured" document.
 *
 * Hand-rendered HTML with no React, no Tailwind, no fonts, no i18n and no globals.css — because
 * this page exists for the case where the application could not boot. Depending on any of those
 * would mean depending on the thing that might be broken. That is also why `react-dom/server` is
 * not imported here: Next.js refuses it in the proxy layer, and the constraint is correct.
 *
 * Escaping is done by one helper that every interpolation goes through. Variable names are a
 * closed set today, but this page is served unauthenticated: an escaping bug would be an XSS on the
 * deployment's most exposed surface.
 */
import { BRAND } from "@/lib/brand";
import type { ConfigIssue } from "@/lib/config/issues";

const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
const SANS = "system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif";

/** The only way text reaches the document. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Structure, in order of audience:
 *   1. what happened, in one sentence a visitor can read and not blame themselves for;
 *   2. the operator's list — variable, failing rule, remedy — collapsed by default, because the
 *      visitor does not need it and the operator will open it;
 *   3. sanitized identifiers: environment, commit, region. Never a hostname, a URL or a secret.
 */
export function renderConfigurationDocument(
  issues: readonly ConfigIssue[],
  facts: { commit: string | null; environment: string | null; region: string | null },
): string {
  const problems = issues
    .map(
      (issue) => `
        <li style="padding-top:0.875rem;border-top:1px solid #EFEDE6">
          <p style="margin:0;font-family:${MONO};font-size:0.8125rem;font-weight:600">
            ${escapeHtml(issue.variable)} <span style="font-weight:400;color:#8A5A12">${escapeHtml(issue.code)}</span>
          </p>
          <p style="margin:0.25rem 0 0;font-size:0.875rem;line-height:1.5">${escapeHtml(issue.message)}</p>
          <p style="margin:0.25rem 0 0;font-size:0.8125rem;line-height:1.5;color:#4A5A55">${escapeHtml(issue.remedy)}</p>
        </li>`,
    )
    .join("");

  const facts_ = [
    "reason        required_configuration_missing",
    `environment   ${facts.environment ?? "unknown"}`,
    facts.commit ? `commit        ${facts.commit}` : null,
    facts.region ? `region        ${facts.region}` : null,
    "details       /api/health  ·  Vercel → Deployments → Logs",
  ]
    .filter(Boolean)
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Deployment not configured</title>
</head>
<body style="margin:0">
<main style="font-family:${SANS};background:#F6F5F1;color:#1C2B27;min-height:100dvh;display:grid;place-items:center;padding:2rem 1.25rem">
  <div style="width:100%;max-width:40rem">
    <p style="margin:0;font-size:0.8125rem;letter-spacing:0.08em;text-transform:uppercase;color:#176B5B;font-weight:600">${escapeHtml(BRAND.name)}</p>
    <h1 style="margin:0.5rem 0 0;font-size:1.5rem;line-height:1.25">This deployment is not configured yet</h1>
    <p style="margin:0.75rem 0 0;font-size:0.9375rem;line-height:1.6;color:#4A5A55">
      The site is deployed, but it is missing settings it needs before it can serve any page.
      If you are visiting, nothing you did caused this — please try again later.
    </p>
    <details style="margin-top:1.5rem;border:1px solid #DCD9D0;border-radius:0.5rem;background:#FFFFFF">
      <summary style="cursor:pointer;padding:0.75rem 1rem;font-size:0.875rem;font-weight:600">
        Operator details — ${issues.length} problem${issues.length === 1 ? "" : "s"} to fix
      </summary>
      <ul style="margin:0;padding:0 1rem 1rem;list-style:none">${problems}
      </ul>
    </details>
    <p style="margin:1.25rem 0 0;font-size:0.75rem;line-height:1.7;color:#6B7A75;font-family:${MONO};white-space:pre-wrap">${escapeHtml(facts_)}</p>
  </div>
</main>
</body>
</html>`;
}
