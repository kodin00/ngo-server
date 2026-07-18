import { sql } from "drizzle-orm";
import type { Transaction } from "../db/index.js";

/** Serializes security-sensitive operations across API instances. */
export async function lockKeys(tx: Transaction, keys: string[]) {
  for (const key of [...new Set(keys)].sort()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  }
}
