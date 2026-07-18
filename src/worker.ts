import { createClient } from "redis";
import { RoomServiceClient } from "livekit-server-sdk";
import { z } from "zod";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { liveKitApiUrl, loadConfig } from "./config.js";
import { createDatabase } from "./db/index.js";
import { outboxEvents } from "./db/schema.js";
import { realtimeEnvelope } from "./lib/outbox.js";
import { reconcileLifecycle } from "./services/lifecycle.js";

const config = loadConfig();
const { db, pool } = createDatabase(config);
const redis = createClient({ url: config.REDIS_URL });
const livekit = new RoomServiceClient(liveKitApiUrl(config), config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET);
redis.on("error", (error) => console.error("Redis worker error", error));
await redis.connect();
let stopping = false;

async function processBatch() {
  const events = await db.transaction(async (tx) => {
    const result = await tx.execute(sql<{ id: string }>`SELECT id FROM outbox_events WHERE published_at IS NULL ORDER BY occurred_at LIMIT 100 FOR UPDATE SKIP LOCKED`);
    if (!result.rows.length) return [];
    const ids = result.rows.map((row) => String(row.id));
    return tx.select().from(outboxEvents).where(inArray(outboxEvents.id, ids)).orderBy(asc(outboxEvents.occurredAt));
  });
  for (const event of events) {
    try {
      if (event.type === "livekit.participant.remove") {
        const payload = z.object({ roomName: z.string().min(1), userId: z.string().uuid() }).parse(event.payload);
        try { await livekit.removeParticipant(payload.roomName, payload.userId); } catch (error) { if (!isNotFound(error)) throw error; }
      } else if (event.type === "livekit.room.delete") {
        const payload = z.object({ roomName: z.string().min(1) }).parse(event.payload);
        try { await livekit.deleteRoom(payload.roomName); } catch (error) { if (!isNotFound(error)) throw error; }
      } else {
        await redis.publish("realtime", JSON.stringify({ audienceUserIds: event.audienceUserIds, envelope: realtimeEnvelope(event) }));
      }
      await db.update(outboxEvents).set({ publishedAt: new Date(), attempts: sql`${outboxEvents.attempts} + 1` }).where(and(eq(outboxEvents.id, event.id), isNull(outboxEvents.publishedAt)));
    } catch (error) {
      console.error("Failed to publish outbox event", event.id, error);
      await db.update(outboxEvents).set({ attempts: sql`${outboxEvents.attempts} + 1` }).where(eq(outboxEvents.id, event.id));
    }
  }
  return events;
}

function isNotFound(error: unknown) {
  const candidate = error as { status?: number; statusCode?: number; code?: number | string; message?: string };
  return candidate.status === 404 || candidate.statusCode === 404 || candidate.code === 404 || candidate.code === "404" || /not found/i.test(candidate.message ?? "");
}

async function main() {
  let nextLifecycleRunAt = 0;
  while (!stopping) {
    if (Date.now() >= nextLifecycleRunAt) {
      await reconcileLifecycle(db);
      nextLifecycleRunAt = Date.now() + 1_000;
    }
    const batch = await processBatch();
    if (!batch.length) await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const shutdown = () => { stopping = true; };
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
await main();
redis.destroy();
await pool.end();
