import "server-only";
import pg, { type PoolClient, type QueryResultRow } from "pg";
import { pool } from "@/db";
import { APP_ROLE_PATTERN, DEFAULT_APP_ROLE } from "@/lib/config/issues";

// Return SQL `date` columns as plain "YYYY-MM-DD" strings (no timezone drift).
// NUMERIC stays a string: money is never converted to a float in the data layer.
pg.types.setTypeParser(1082, (v: string) => v);

export type Db = PoolClient;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * Database role the app drops to for every request ("authenticated"). When set, PostgreSQL row-level security
 * applies to the app itself, so a forgotten `where school_id = ...` cannot leak another school's data.
 * Leave unset ONLY while the write paths listed by `npm run audit:rls` are being migrated (docs/SECURITY-ROLLOUT.md).
 */
const configuredRole = process.env.DB_APP_ROLE?.trim() || null;
if (configuredRole && !APP_ROLE_PATTERN.test(configuredRole)) {
  throw new Error("[FATAL] DB_APP_ROLE is not a valid unquoted PostgreSQL role name");
}
const APP_ROLE = configuredRole;
if (!APP_ROLE && process.env.NODE_ENV === "production") {
  // FAIL CLOSED: In production, if DB_APP_ROLE is not set, the application
  // runs as the database owner which BYPASSES all RLS policies. This would
  // allow any authenticated user to read/modify any school's data.
  // We must refuse to start rather than run without tenant isolation.
  throw new Error(
    "[FATAL] DB_APP_ROLE is not set or invalid. " +
    "Row-level security cannot be bypassed in production. " +
    `Set DB_APP_ROLE=${DEFAULT_APP_ROLE} in your Vercel environment variables.`
  );
}

let roleValidated = false;
async function validateAppRole(client: PoolClient) {
  if (!APP_ROLE || roleValidated) return;
  const r = (await client.query<{
    rolsuper: boolean; rolbypassrls: boolean; can_assume: boolean;
  }>(
    `select r.rolsuper, r.rolbypassrls,
            pg_has_role(current_user, r.oid, 'MEMBER') as can_assume
       from pg_roles r where r.rolname = $1`,
    [APP_ROLE],
  )).rows[0];
  if (!r) throw new Error(`[FATAL] DB_APP_ROLE "${APP_ROLE}" does not exist`);
  if (r.rolsuper || r.rolbypassrls) {
    throw new Error(`[FATAL] DB_APP_ROLE "${APP_ROLE}" can bypass row-level security`);
  }
  if (!r.can_assume) {
    throw new Error(`[FATAL] Database connection role cannot assume DB_APP_ROLE "${APP_ROLE}"`);
  }
  roleValidated = true;
}

/**
 * Run work as an authenticated end user.
 * Role and JWT settings are transaction-local, so pooled connections can never
 * retain one request's identity. The role itself is validated before first use.
 */
export async function withUser<T>(userId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  if (!UUID.test(userId)) throw new Error("withUser requires a user id (uuid)");
  const client = await pool.connect();
  try {
    await validateAppRole(client);
    await client.query("begin");

    if (APP_ROLE) await client.query(`set local role ${APP_ROLE}`); // identifier validated above
    await client.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await client.query("select set_config('request.jwt.claim.role', 'authenticated', true)");

    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function rows<T extends QueryResultRow>(db: Db, text: string, params: unknown[] = []): Promise<T[]> {
  return (await db.query<T>(text, params)).rows;
}

export async function one<T extends QueryResultRow>(db: Db, text: string, params: unknown[] = []): Promise<T | null> {
  return (await db.query<T>(text, params)).rows[0] ?? null;
}

/** Escape LIKE wildcards in user-supplied search text. */
export function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}
