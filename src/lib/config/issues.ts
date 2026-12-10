/**
 * One source of truth for "is this deployment configured?".
 *
 * The application used to answer that question only by throwing, at module load, from
 * `src/db/index.ts`, `src/db/auth.ts` and `src/lib/better-auth.ts`. That is a correct fail-closed
 * decision, but a throw during module evaluation cannot be caught by a React error boundary — it
 * happens before any component renders — so on Vercel it surfaced as the platform's opaque
 * "A server error occurred / ERROR <digits>" page, with no indication of which variable was wrong.
 *
 * This module states the same rules as DATA so two callers can share them:
 *   1. `src/proxy.ts` — refuses every request before any page or route module is evaluated, so the
 *      operator gets a legible page instead of a crash;
 *   2. `npm run check:deploy` — asserts a live deployment answers correctly.
 *
 * Rules are deliberately duplicated in *behaviour* (the imports below still throw on their own) and
 * shared in *constants*: `AUTH_SCHEMA` and `DEFAULT_AUTH_ROLE` are exported from here and imported
 * by `src/db/auth.ts`, so the gate and the app cannot drift on the values that matter.
 *
 * Two properties this module must keep:
 *   - It never echoes a configured VALUE. Errors name the variable and the rule only. `APP_URL` is
 *     not a secret, but a connection string is, and one careless interpolation would leak it into
 *     an unauthenticated page and into CI logs.
 *   - It never touches the network. It is pure environment inspection, safe to run on every request
 *     of a cold instance.
 *
 * It is intentionally not marked `server-only`: the proxy layer is a server layer but not a React
 * Server Components layer, and it contains no secret-bearing code.
 */
import { validateAppUrl } from "@/lib/app-url";
import { AUTH_SCHEMA } from "@/lib/auth-db-readiness";

export { AUTH_SCHEMA };
import { checkDatabaseTargets } from "@/lib/database-target";

/** The RLS role the application drops to per request. Shared with src/lib/db.ts. */
export const DEFAULT_APP_ROLE = "authenticated" as const;
/** A safe, unquoted PostgreSQL role name. Shared with src/lib/db.ts so the rule cannot drift. */
export const APP_ROLE_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;
/** The role Better Auth must log in as. Shared with src/db/auth.ts so the two cannot disagree. */
export const DEFAULT_AUTH_ROLE = "better_auth_runtime" as const;
/** Better Auth refuses to sign a token with a shorter secret. Mirrored from src/lib/better-auth.ts. */
export const MIN_AUTH_SECRET_LENGTH = 32;

/**
 * The variables that must be present for the deployment to serve anything at all.
 *
 * Derived from the same inspection the gate runs, so this list cannot drift from the gate. Consumed
 * by `/api/health` so that a `required_configuration_missing` answer names the variable rather than
 * leaving an operator to compare a list by eye — which is how a missing `DB_APP_ROLE` and a missing
 * `APP_URL` both presented as the same opaque code.
 */
export const REQUIRED_RUNTIME_VARIABLES = [
  "DATABASE_URL",
  "AUTH_DATABASE_URL",
  "BETTER_AUTH_SECRET",
  "UPLOAD_INTENT_SECRET",
  "APP_URL",
  "DB_APP_ROLE",
] as const;

export type ConfigIssue = {
  /** The environment variable an operator must change. Never its value. */
  variable: string;
  /** Stable, machine-readable reason. Safe to display and to log. */
  code: string;
  /** What is wrong, in one sentence, without the value. */
  message: string;
  /** What to do about it. */
  remedy: string;
};

export type ConfigReport = { ready: true } | { ready: false; issues: ConfigIssue[] };

type Env = Record<string, string | undefined>;

const unset = (variable: string, remedy: string): ConfigIssue => ({
  variable,
  code: "missing",
  message: `${variable} is not set.`,
  remedy,
});

/**
 * Mirrors the boot-time rules, in the order the imports apply them. Every returned issue is fatal:
 * the application would throw on import, so no page can render.
 */
export function inspectRuntimeConfiguration(env: Env = process.env): ConfigReport {
  const issues: ConfigIssue[] = [];
  const read = (name: string) => env[name]?.trim() ?? "";
  const isProduction = env.NODE_ENV === "production";

  const databaseUrl = read("DATABASE_URL");
  if (!databaseUrl) {
    issues.push(unset("DATABASE_URL", "Set the pooled application connection string for this environment, then redeploy."));
  }

  const authUrl = read("AUTH_DATABASE_URL");
  if (!authUrl) {
    issues.push(unset("AUTH_DATABASE_URL", "Set the restricted Better Auth login for this environment, then redeploy."));
  }

  const secret = read("BETTER_AUTH_SECRET");
  if (!secret) {
    issues.push(unset("BETTER_AUTH_SECRET", "Set a random secret of at least 32 characters, then redeploy."));
  } else if (secret.length < MIN_AUTH_SECRET_LENGTH) {
    issues.push({
      variable: "BETTER_AUTH_SECRET",
      code: "too_short",
      message: `BETTER_AUTH_SECRET is shorter than ${MIN_AUTH_SECRET_LENGTH} characters.`,
      remedy: "Replace it with a random value of at least 32 characters, then redeploy.",
    });
  }

  // Part of the runtime contract: without it no document can be filed at all (the
  // BETTER_AUTH_SECRET fallback was removed in Section 3 hardening). Not fatal at boot, but it
  // belongs in the same answer — "which settings are missing" should not take two endpoints.
  if (!read("UPLOAD_INTENT_SECRET")) {
    issues.push(unset("UPLOAD_INTENT_SECRET", "Set a random secret for document upload intents, then redeploy."));
  }

  const appUrl = read("APP_URL");
  if (!appUrl) {
    issues.push(unset("APP_URL", "Set the public origin of this deployment, for example https://app.example.com, then redeploy."));
  } else {
    // `validateAppUrl` throws a message that names the rule and never the value.
    try {
      validateAppUrl(appUrl, env.NODE_ENV);
    } catch (error) {
      issues.push({
        variable: "APP_URL",
        code: "invalid",
        message: error instanceof Error ? error.message : "APP_URL is not a valid origin.",
        remedy: "Use the bare origin only — no path, query, fragment, credentials — and HTTPS in production, then redeploy.",
      });
    }
  }

  // The checks below only apply in production, exactly as src/db/auth.ts gates them. A developer
  // running `next dev` against one local login must not be gated out of the application.
  if (!isProduction) return issues.length ? { ready: false, issues } : { ready: true };

  // Row-level security. src/lib/db.ts refuses to start in production without this, because the
  // application would otherwise run as the database owner and bypass every tenant policy. It is
  // checked here for the same reason as everything else: the page must be able to say so.
  const appRole = read("DB_APP_ROLE");
  if (!appRole) {
    issues.push({
      variable: "DB_APP_ROLE",
      code: "missing",
      message: "DB_APP_ROLE is not set, so row-level security cannot be applied in production.",
      remedy: `Set DB_APP_ROLE=${DEFAULT_APP_ROLE}, then redeploy.`,
    });
  } else if (!APP_ROLE_PATTERN.test(appRole)) {
    issues.push({
      variable: "DB_APP_ROLE",
      code: "invalid",
      message: "DB_APP_ROLE is not a valid unquoted PostgreSQL role name.",
      remedy: `Use lowercase letters, digits and underscores, for example ${DEFAULT_APP_ROLE}, then redeploy.`,
    });
  }

  const expectedRole = read("AUTH_DB_ROLE") || DEFAULT_AUTH_ROLE;

  if (read("AUTH_DB_SCHEMA") && read("AUTH_DB_SCHEMA") !== AUTH_SCHEMA) {
    issues.push({
      variable: "AUTH_DB_SCHEMA",
      code: "wrong_schema",
      message: `AUTH_DB_SCHEMA must be "${AUTH_SCHEMA}".`,
      remedy: `Set AUTH_DB_SCHEMA=${AUTH_SCHEMA}, then redeploy.`,
    });
  }

  if (databaseUrl && authUrl) {
    let appUser = "";
    let authUser = "";
    try {
      appUser = new URL(databaseUrl).username;
      authUser = new URL(authUrl).username;
    } catch {
      issues.push({
        variable: "DATABASE_URL",
        code: "invalid_url",
        message: "A database connection string is not a valid URL.",
        remedy: "Re-copy DATABASE_URL and AUTH_DATABASE_URL from the database provider in full, then redeploy.",
      });
    }

    if (appUser && authUser) {
      if (appUser === authUser) {
        issues.push({
          variable: "AUTH_DATABASE_URL",
          code: "shared_role",
          message: "AUTH_DATABASE_URL uses the same database role as DATABASE_URL.",
          remedy: `Better Auth must log in as its own restricted role (${DEFAULT_AUTH_ROLE}). Provision it with npm run db:provision-runtime, then redeploy.`,
        });
      } else if (authUser !== expectedRole) {
        issues.push({
          variable: "AUTH_DATABASE_URL",
          code: "role_mismatch",
          message: "The AUTH_DATABASE_URL login does not match AUTH_DB_ROLE.",
          remedy: `Use the ${expectedRole} login in AUTH_DATABASE_URL, or correct AUTH_DB_ROLE to the role that login belongs to, then redeploy.`,
        });
      }
    }

    const target = checkDatabaseTargets(databaseUrl, authUrl, read("DATABASE_TARGET_FINGERPRINT") || undefined);
    if (!target.ok) {
      issues.push({
        variable: "DATABASE_TARGET_FINGERPRINT",
        code: target.code,
        message:
          target.code === "different_database"
            ? "DATABASE_URL and AUTH_DATABASE_URL point at different databases."
            : target.code === "different_endpoint"
              ? "DATABASE_URL and AUTH_DATABASE_URL point at different endpoints."
              : target.code === "expected_mismatch"
                ? "DATABASE_TARGET_FINGERPRINT does not match the configured database."
                : "The configured database target could not be validated.",
        remedy:
          "Both URLs must address the same database, and DATABASE_TARGET_FINGERPRINT must be the fingerprint printed by npm run auth:target-fingerprint for that database. Fix, then redeploy.",
      });
    }
  }

  return issues.length ? { ready: false, issues } : { ready: true };
}

/** Sanitized facts for the page and for logs. Never includes a value. */
export function deploymentFacts(env: Env = process.env) {
  return {
    commit: env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) || null,
    environment: env.VERCEL_ENV || env.NODE_ENV || null,
    region: env.VERCEL_REGION || null,
  };
}
