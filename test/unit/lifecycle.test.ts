import { describe, expect, it } from "vitest";
import { shouldExpireCall, shouldExpireVoiceReservation, VOICE_RESERVATION_GRACE_MS } from "../../src/services/lifecycle.js";

const now = new Date("2026-07-17T12:00:00.000Z");

describe("background lifecycle policy", () => {
  it("expires ringing calls at their deadline", () => {
    expect(shouldExpireCall({ status: "ringing", ringsUntil: new Date(now.getTime() - 1) }, now)).toBe(true);
    expect(shouldExpireCall({ status: "ringing", ringsUntil: new Date(now.getTime() + 1) }, now)).toBe(false);
    expect(shouldExpireCall({ status: "accepted", ringsUntil: new Date(now.getTime() - 1) }, now)).toBe(false);
  });

  it("releases only stale, unconfirmed voice reservations", () => {
    const stale = new Date(now.getTime() - VOICE_RESERVATION_GRACE_MS - 1);
    expect(shouldExpireVoiceReservation({ active: true, joinedAt: stale, confirmedAt: null }, now)).toBe(true);
    expect(shouldExpireVoiceReservation({ active: false, joinedAt: stale, confirmedAt: null }, now)).toBe(false);
    expect(shouldExpireVoiceReservation({ active: true, joinedAt: new Date(now.getTime() - 1_000), confirmedAt: null }, now)).toBe(false);
  });

  it("never expires confirmed long-running voice sessions", () => {
    const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
    expect(shouldExpireVoiceReservation({ active: true, joinedAt: weekAgo, confirmedAt: weekAgo }, now)).toBe(false);
  });
});
