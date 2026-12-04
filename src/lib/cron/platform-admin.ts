import "server-only";
import type { PoolClient } from "pg";
import { pool } from "@/db";

const ROLE = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * Run scheduled work with the platform-administrator identity under the real
 * application role (RLS and permission checks stay in force).  The admin is
 * resolved BEFORE the role switch.
 *
 * S2-013: worker contracts are NOT reachable from the application role (the NOLOGIN
 * worker roles are not members of `authenticated`). `asWorker` runs a statement
 * under an allowlisted worker role while keeping the admin's identity claim set on
 * the same connection, so is_platform_admin() still passes, then restores the
 * application role.
 */
type WorkerRole = "maintenance_service" | "settlement_service" | "sms_service";

export async function asPlatformAdmin<T>(
  fn: (c: PoolClient, asWorker: <R>(role: WorkerRole, q: (db: PoolClient) => Promise<R>) => Promise<R>) => Promise<T>,
): Promise<T> {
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
    const asWorker = async <R>(role: WorkerRole, q: (db: PoolClient) => Promise<R>): Promise<R> => {
      await client.query(`set local role ${role}`);
      try {
        return await q(client);
      } finally {
        // back to the application role, identity claim intact
        await client.query(`set local role ${appRole}`);
      }
    };
    const out = await fn(client, asWorker);
    await client.query("commit");
    return out;
  } catch (e) {
    await client.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
