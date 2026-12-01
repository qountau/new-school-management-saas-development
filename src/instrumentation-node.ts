import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Node-only part of the sandbox database bootstrap (see instrumentation.ts). */
export async function bootstrapLocalDatabase(): Promise<void> {
  if (process.env.LOCAL_DB_BOOTSTRAP !== "1" || !process.env.DATABASE_URL) return;
  if (process.env.NODE_ENV === "production") {
    console.warn("[bootstrap] LOCAL_DB_BOOTSTRAP=1 applies migrations on every start. Prefer `npm run migrate` from CI with the direct (unpooled) database URL.");
  }
  // Resolved at runtime so the bundler does not try to analyse the plain-JS runner.
  const dynamicImport = new Function("p", "return import(p)") as (p: string) => Promise<{
    runLocalMigrations: (url: string, root: string, log: (m: string) => void) => Promise<number>;
  }>;
  try {
    const mod = await dynamicImport(pathToFileURL(join(process.cwd(), "scripts/lib/migrate.mjs")).href);
    const n = await mod.runLocalMigrations(process.env.DATABASE_URL, process.cwd(), () => undefined);
    if (n > 0) console.log(`[bootstrap] applied ${n} migration(s)`);
  } catch (e) {
    console.error("[bootstrap] migration failed:", e instanceof Error ? e.message : "unknown error");
  }
}

