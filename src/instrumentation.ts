/**
 * Sandbox-only database bootstrap. When LOCAL_DB_BOOTSTRAP=1 (plain PostgreSQL, no Supabase)
 * the SQL files in supabase/migrations are applied on server start. The runner is idempotent
 * and records applied files. On Supabase this is never enabled; use `supabase db push`.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { bootstrapLocalDatabase } = await import("./instrumentation-node");
    await bootstrapLocalDatabase();
  }
}

