import { migrate } from "drizzle-orm/node-postgres/migrator";
import { resolve } from "node:path";
import { loadConfig } from "./config.js";
import { createDatabase } from "./db/index.js";

const config = loadConfig();
const { db, pool } = createDatabase(config);
try {
  await migrate(db, { migrationsFolder: process.env.DRIZZLE_MIGRATIONS_PATH ?? resolve(process.cwd(), "drizzle") });
} finally {
  await pool.end();
}
