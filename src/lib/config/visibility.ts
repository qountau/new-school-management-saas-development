/**
 * What does the running process actually see?
 *
 * `/api/health` answers "is this deployment usable". This answers the next question, which every
 * incident reaches: "is the variable I set in the dashboard the one this process has in memory?"
 * Those are different questions with different answers, because an environment variable is frozen
 * into a deployment at build time — editing it in the dashboard does nothing to a running
 * deployment, and pressing Redeploy can rebuild the *previous* commit rather than the current
 * branch head.
 *
 * The output is built to be safe to paste into an issue tracker:
 *
 *   - a value is NEVER returned, not even truncated;
 *   - for secret-bearing names, not even the LENGTH is returned — only whether it satisfies the
 *     minimum the code enforces, where a minimum exists;
 *   - whitespace and newline flags are booleans, which is the single most common real cause
 *     (a value pasted from a terminal carries a trailing newline);
 *   - for connection strings, the derived facts an operator needs — scheme, login role, whether a
 *     password is present — and the non-secret target fingerprint, which is a one-way digest.
 *
 * The distinction that matters is `present: true, usable: false`: the variable exists, so "it is
 * missing" is the wrong answer, and the remedy is to correct it rather than to create it.
 */

/** Names whose VALUE must never influence anything observable — not length, not a prefix. */
const SECRET_NAME = /(SECRET|PASSWORD|PASSWD|_KEY|APIKEY|TOKEN|CREDENTIAL|PRIVATE|CLIENT_ID)/i;

/** Names that are connection strings: useful facts can be derived without revealing the secret. */
const CONNECTION_STRING = /^(DATABASE_URL|AUTH_DATABASE_URL|DATABASE_URL_UNPOOLED|RUNTIME_DATABASE_URL)$/;

/** Minimums the code actually enforces. Reporting a length against a made-up rule would be a lie. */
const MINIMUM_LENGTH: Record<string, number> = {
  BETTER_AUTH_SECRET: 32, // src/lib/better-auth.ts
  CRON_SECRET: 32, // src/lib/cron/auth.ts MIN_CRON_SECRET_LENGTH
};

export type VariableReport = {
  name: string;
  present: boolean;
  /** Present and not whitespace-only. This is the `.trim()` rule the application applies. */
  usable: boolean;
  /** The value has leading or trailing whitespace — usually a paste artefact. */
  surroundingWhitespace?: boolean;
  containsNewline?: boolean;
  secret: boolean;
  /** Only for non-secret names. */
  length?: number;
  /** Only where the code enforces a minimum. */
  meetsMinimumLength?: boolean;
  url?: {
    parseable: boolean;
    scheme?: string;
    /** The login role. Not a credential; already surfaced by /api/health as expected_role. */
    username?: string;
    hasPassword: boolean;
    /** sha256(endpoint + port + database), the value DATABASE_TARGET_FINGERPRINT must equal. */
    fingerprint?: string;
    /** Hostname ends in a pooler suffix — the wrong URL for migrations, right for runtime. */
    poolerHostname?: boolean;
  };
};

/**
 * Describe one variable without disclosing it.
 *
 * `fingerprint` is supplied by the caller so this module stays free of the database-target import
 * and therefore trivially testable.
 */
export function describeVariable(
  name: string,
  raw: string | undefined,
  fingerprint?: (connectionString: string) => string | undefined,
): VariableReport {
  const value = raw ?? "";
  const present = raw !== undefined;
  const trimmed = value.trim();
  const secret = SECRET_NAME.test(name) || CONNECTION_STRING.test(name);
  const report: VariableReport = { name, present, usable: Boolean(trimmed), secret };

  if (!present) return report;

  if (value !== trimmed) report.surroundingWhitespace = true;
  if (/[\r\n]/.test(value)) report.containsNewline = true;

  const minimum = MINIMUM_LENGTH[name];
  if (minimum !== undefined) report.meetsMinimumLength = trimmed.length >= minimum;
  else if (!secret) report.length = trimmed.length;

  if (CONNECTION_STRING.test(name) && trimmed) report.url = describeConnectionString(trimmed, fingerprint);

  return report;
}

function describeConnectionString(value: string, fingerprint?: (connectionString: string) => string | undefined): VariableReport["url"] {
  const hasPassword = /:\/\/[^:@/]+:[^@]*@/.test(value);
  try {
    const parsed = new URL(value);
    if (!/^postgres(ql)?:$/.test(parsed.protocol) || !parsed.hostname) {
      return { parseable: false, hasPassword };
    }
    return {
      parseable: true,
      scheme: parsed.protocol.replace(/:$/, ""),
      username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
      hasPassword,
      fingerprint: fingerprint?.(value),
      poolerHostname: /-pooler\./.test(parsed.hostname),
    };
  } catch {
    return { parseable: false, hasPassword };
  }
}

/**
 * The build this process is running.
 *
 * `commit` is the fact that settles "is the fresh deployment actually fresh": a deployment built
 * before a fix was merged cannot contain it, however many times the button is pressed.
 */
export function describeBuild(env: Record<string, string | undefined>) {
  return {
    commit: env.VERCEL_GIT_COMMIT_SHA ?? null,
    commitShort: env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
    branch: env.VERCEL_GIT_COMMIT_REF ?? null,
    repo: env.VERCEL_GIT_REPO_SLUG ?? null,
    // production | preview | development. A variable scoped to Production is absent here on a
    // Preview deployment, which is the second most common cause of this failure.
    environment: env.VERCEL_ENV ?? env.NODE_ENV ?? null,
    targetEnvironment: env.VERCEL_TARGET_ENV ?? null,
    deploymentId: env.VERCEL_DEPLOYMENT_ID ?? null,
    url: env.VERCEL_URL ?? null,
    region: env.VERCEL_REGION ?? null,
  };
}

/** Names worth reporting for this deployment. Curated: every name the code reads for a decision. */
export const DIAGNOSTIC_VARIABLES = [
  "DATABASE_URL",
  "AUTH_DATABASE_URL",
  "DATABASE_URL_UNPOOLED",
  "RUNTIME_DATABASE_URL",
  "AUTH_DB_ROLE",
  "AUTH_DB_SCHEMA",
  "DATABASE_TARGET_FINGERPRINT",
  "BETTER_AUTH_SECRET",
  "UPLOAD_INTENT_SECRET",
  "APP_URL",
  "DB_APP_ROLE",
  "CRON_SECRET",
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_USER",
  "SMTP_PASSWORD",
  "MAIL_FROM",
  "ONLINE_PAYMENTS_ENABLED",
  "AZAMPAY_ENVIRONMENT",
] as const;
