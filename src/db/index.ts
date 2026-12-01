import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

const globalForDb = globalThis as typeof globalThis & { __shuledeskPool?: Pool };

const int = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

export const pool =
  globalForDb.__shuledeskPool ??
  new Pool({
    connectionString: databaseUrl,
    // Explicit limits: a hung query or leaked connection must never exhaust the database.
    max: int(process.env.DB_POOL_MAX, 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: int(process.env.DB_STATEMENT_TIMEOUT_MS, 20_000),
    idle_in_transaction_session_timeout: 20_000,
    application_name: "shuledesk",
  });

pool.on("error", (err) => console.error("[db] idle client error", err.message));
if (process.env.NODE_ENV !== "production") globalForDb.__shuledeskPool = pool;

export const db = drizzle(pool);
