import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import type { Config } from "../config.js";
import * as schema from "./schema.js";

export function createDatabase(config: Config) {
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 20 });
  return { pool, db: drizzle(pool, { schema }) };
}

export type Database = ReturnType<typeof createDatabase>["db"];
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
