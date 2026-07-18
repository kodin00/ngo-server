import type { Transaction } from "../db/index.js";
import { outboxEvents } from "../db/schema.js";

export async function enqueue(tx: Transaction, type: string, audienceUserIds: string[], payload: unknown) {
  const [event] = await tx.insert(outboxEvents).values({ type, audienceUserIds: [...new Set(audienceUserIds)], payload }).returning();
  return event!;
}

export function realtimeEnvelope(event: { id: string; type: string; occurredAt: Date; payload: unknown }) {
  return { eventId: event.id, type: event.type, occurredAt: event.occurredAt.toISOString(), payload: event.payload };
}
