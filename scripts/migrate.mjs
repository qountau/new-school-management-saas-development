import "dotenv/config";
import { runLocalMigrations } from "./lib/migrate.mjs";

// Migrations require Neon's direct connection. Never run DDL through the
// transaction pooler used by serverless runtime requests.
const url = process.env.DATABASE_URL_UNPOOLED;
if (!url) {
  console.error("DATABASE_URL_UNPOOLED is required for migrations");
  process.exit(1);
}
runLocalMigrations(url)
  .then((n) => console.log(`done: ${n} migration(s) applied`))
  .catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
