import "dotenv/config";
import { runLocalMigrations } from "./lib/migrate.mjs";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
runLocalMigrations(url)
  .then((n) => console.log(`done: ${n} migration(s) applied`))
  .catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
