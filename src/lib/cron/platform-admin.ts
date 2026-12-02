import "server-only";
import type { PoolClient } from "pg";
import { pool } from "@/db";

const ROLE = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * Run scheduled work with the platform-administrator identity under the real
 * application role (RLS and permission checks stay in force).  The admin is
 * resolved BEFORE the role switch.
 */
export async function asPlatformAdmin<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const appRole = process.env.DB_APP_ROLE ?? "authenticated";
  if (!ROLE.test(appRole)) throw new Error("DB_APP_ROLE is not a valid role name");
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("set local role maintenance_service");
    const admin = (await client.query<{ user_id: string | null }>(
      "select public.platform_automation_actor() as user_id",
    )).rows[0];
    if (!admin?.user_id) throw new Error("No platform administrator is configured");
    await client.query("reset role");
    await client.query(`set local role ${appRole}`);
    await client.query("select set_config('request.jwt.claim.sub', $1, true)", [admin.user_id]);
    const out = await fn(client);
    await client.query("commit");
    return out;
  } catch (e) {
    await client.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
