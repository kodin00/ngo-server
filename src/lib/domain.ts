import { createHash, randomBytes } from "node:crypto";

export function orderedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function newRefreshToken(): string {
  return randomBytes(48).toString("base64url");
}

export function roomName(prefix: "call" | "channel", id: string): string {
  return `${prefix}_${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;
}

export function sanitizeContent(content: string): string {
  const value = content.trim();
  if (!value) throw new Error("Message cannot be empty");
  if (value.length > 4_000) throw new Error("Message is too long");
  return value;
}

export function mediaUrl(imageId: string | null | undefined): string | null {
  return imageId ? `/v1/media/${imageId}` : null;
}

export function userSummaryDto(user: { id: string; username: string; avatarImageId: string | null }) {
  return { id: user.id, username: user.username, avatarUrl: mediaUrl(user.avatarImageId) };
}
