import "server-only";
import pg, { type PoolClient, type QueryResultRow } from "pg";
import { pool } from "@/db";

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
const APP_ROLE = process.env.DB_APP_ROLE && /^[a-z_][a-z0-9_]{0,62}$/.test(process.env.DB_APP_ROLE) ? process.env.DB_APP_ROLE : null;
if (!APP_ROLE && process.env.NODE_ENV === "production") {
  console.warn("[security] DB_APP_ROLE is not set: row-level security is NOT enforced for application queries.");
}

/**
 * Run work as an authenticated end user. 
 * Sets the JWT subject so RLS policies and auth.uid() resolve to this user, and (when DB_APP_ROLE is set)
 * drops to the non-owner role so those policies are actually enforced.
 */
export async function withUser<T>(userId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    
    if (!UUID.test(userId)) throw new Error("withUser requires a user id (uuid)");
    if (APP_ROLE) await client.query(`set local role ${APP_ROLE}`); // identifier validated above
    await client.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    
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
