// Copies the live database to a consistent snapshot. Safe to run while the bot is up.
//   npm run backup                 # data/backups/tribunal-YYYY-MM-DD.db next to the database
//   npm run backup -- some/file.db # anywhere else
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { run } from "./cli.js";
import { loadSettings } from "./config.js";

await run(async () => {
  const config = loadSettings();
  if (!existsSync(config.databasePath)) {
    throw new Error(`no database at ${config.databasePath} yet; start the bot first`);
  }
  const dest =
    process.argv[2] ??
    join(dirname(config.databasePath), "backups", `tribunal-${new Date().toISOString().slice(0, 10)}.db`);
  mkdirSync(dirname(dest), { recursive: true });
  const db = new DatabaseSync(config.databasePath, { readOnly: true });
  try {
    await backup(db, dest);
  } finally {
    db.close();
  }
  console.log(dest);
});
