import "server-only";

/**
 * Finding S5-17: `APP_URL` was checked with `baseURL.startsWith("https://")` and then used as the
 * origin for every emailed link and provider redirect. A prefix check accepts `https://` (no
 * host), `https://a b` (a space) and `https://x.test/app` (a path). The first two produce links
 * nobody can open; the third silently moves every verification and reset URL under a path prefix
 * and changes the origin Better Auth uses for cookie scoping and trusted-origin comparison.
 *
 * This parses instead, and enforces what the rest of the codebase already enforces elsewhere
 * (src/lib/storage/config.ts does the same for the R2 endpoint): a real origin, no credentials,
 * no query, no fragment, and HTTPS once deployed.
 *
 * The error names the variable and the rule, never the value — APP_URL is not a secret, but a
 * config error should not paste arbitrary input into a log or a build output either.
 */
export function validateAppUrl(raw: string, nodeEnv: string | undefined): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("APP_URL must be an absolute URL, for example https://app.example.com");
  }
  if (parsed.username || parsed.password) throw new Error("APP_URL must not contain credentials");
  if (parsed.search || parsed.hash) throw new Error("APP_URL must not contain a query or fragment");
  if (parsed.pathname !== "/") {
    throw new Error("APP_URL must be an origin only, without a path");
  }
  if (parsed.protocol !== "https:" && nodeEnv === "production") {
    throw new Error("APP_URL must use HTTPS in production");
  }
  // An origin has a host by definition, but `new URL("https://")` throws and `https://a b` does
  // not, so check the host explicitly rather than relying on either.
  if (!parsed.hostname || /\s/.test(parsed.hostname)) {
    throw new Error("APP_URL must include a valid hostname");
  }
  return parsed.origin;
}
