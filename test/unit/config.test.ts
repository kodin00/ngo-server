import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const valid = {
  DATABASE_URL: "postgres://user:pass@localhost:5432/db",
  REDIS_URL: "redis://localhost:6379",
  JWT_SECRET: "a-secret-that-is-at-least-thirty-two-characters",
  LIVEKIT_URL: "ws://livekit:7880",
  LIVEKIT_API_KEY: "key",
  LIVEKIT_API_SECRET: "secret",
};

describe("configuration", () => {
  it("applies safe MVP defaults", () => {
    const config = loadConfig(valid);
    expect(config.PORT).toBe(3000);
    expect(config.CALL_RING_SECONDS).toBe(45);
    expect(config.VOICE_CHANNEL_CAPACITY).toBe(25);
  });

  it("rejects short JWT secrets", () => {
    expect(() => loadConfig({ ...valid, JWT_SECRET: "short" })).toThrow("JWT_SECRET");
  });

  it("accepts a separate client-reachable LiveKit URL", () => {
    expect(loadConfig({ ...valid, LIVEKIT_PUBLIC_URL: "wss://voice.example.com" }).LIVEKIT_PUBLIC_URL).toBe("wss://voice.example.com");
  });
});
