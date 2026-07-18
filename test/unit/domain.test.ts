import { describe, expect, it } from "vitest";
import { hashToken, orderedPair, roomName, sanitizeContent } from "../../src/lib/domain.js";

describe("domain helpers", () => {
  it("canonicalizes user pairs regardless of direction", () => {
    expect(orderedPair("b", "a")).toEqual(["a", "b"]);
    expect(orderedPair("a", "b")).toEqual(["a", "b"]);
  });

  it("hashes refresh tokens deterministically without retaining the token", () => {
    expect(hashToken("secret")).toHaveLength(64);
    expect(hashToken("secret")).toBe(hashToken("secret"));
    expect(hashToken("secret")).not.toContain("secret");
  });

  it("creates stable opaque LiveKit room names", () => {
    expect(roomName("channel", "group:lobby")).toMatch(/^channel_[a-f0-9]{32}$/);
    expect(roomName("channel", "group:lobby")).toBe(roomName("channel", "group:lobby"));
  });

  it("normalizes valid message content and rejects invalid content", () => {
    expect(sanitizeContent("  hello  ")).toBe("hello");
    expect(() => sanitizeContent("   ")).toThrow("empty");
    expect(() => sanitizeContent("x".repeat(4_001))).toThrow("too long");
  });
});
