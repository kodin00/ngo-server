import { and, eq, isNull, lte } from "drizzle-orm";
import type { Database } from "../db/index.js";
import { outboxEvents, privateCalls, voiceSessions } from "../db/schema.js";

export const VOICE_RESERVATION_GRACE_MS = 6 * 60 * 1_000;

export type CallExpiryCandidate = { status: string; ringsUntil: Date };
export type VoiceReservationCandidate = { active: boolean; joinedAt: Date; confirmedAt: Date | null };

export function shouldExpireCall(call: CallExpiryCandidate, now: Date): boolean {
  return call.status === "ringing" && call.ringsUntil <= now;
}

export function shouldExpireVoiceReservation(session: VoiceReservationCandidate, now: Date): boolean {
  return session.active && session.confirmedAt === null && session.joinedAt.getTime() <= now.getTime() - VOICE_RESERVATION_GRACE_MS;
}

/**
 * Reconciles lifecycle state without relying on a client or GET request.
 * Confirmed voice sessions are deliberately excluded, so a valid long-running
 * call is never ended by the reservation timeout.
 */
export async function reconcileLifecycle(db: Database, now = new Date()) {
  return db.transaction(async (tx) => {
    const expiredCalls = await tx.update(privateCalls)
      .set({ status: "missed", updatedAt: now })
      .where(and(eq(privateCalls.status, "ringing"), lte(privateCalls.ringsUntil, now)))
      .returning();

    if (expiredCalls.length) {
      await tx.insert(outboxEvents).values(expiredCalls.map((call) => ({
        type: "call.missed",
        audienceUserIds: [call.callerId, call.calleeId],
        payload: { call: { ...call, status: "missed" as const } },
      })));
    }

    const reservationCutoff = new Date(now.getTime() - VOICE_RESERVATION_GRACE_MS);
    const expiredReservations = await tx.update(voiceSessions)
      .set({ active: false, leftAt: now })
      .where(and(
        eq(voiceSessions.active, true),
        isNull(voiceSessions.confirmedAt),
        lte(voiceSessions.joinedAt, reservationCutoff),
      ))
      .returning({ id: voiceSessions.id });

    return { missedCalls: expiredCalls.length, releasedVoiceReservations: expiredReservations.length };
  });
}
