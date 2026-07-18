import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import websocket from "@fastify/websocket";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { conversationMembers } from "../db/schema.js";

const incoming = z.discriminatedUnion("type", [
  z.object({ type: z.literal("typing.set"), payload: z.object({ conversationId: z.string().uuid(), isTyping: z.boolean() }) }),
  z.object({ type: z.literal("presence.heartbeat") }),
]);

export const realtimeRoutes: FastifyPluginAsync = async (app) => {
  await app.register(websocket);
  app.get("/realtime", { websocket: true }, async (socket, request) => {
    const queryToken = z.object({ token: z.string().min(1) }).safeParse(request.query);
    const authorization = request.headers.authorization;
    const bearerToken = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
    const token = bearerToken ?? (queryToken.success ? queryToken.data.token : undefined);
    if (!token) return socket.close(1008, "Token required");
    let user: { sub: string; username: string };
    try { user = app.jwt.verify(token); } catch { return socket.close(1008, "Invalid token"); }
    app.realtimeHub.add(user.sub, socket);
    await app.redis.set(`presence:${user.sub}`, "online", { EX: 60 });
    socket.send(JSON.stringify({ eventId: randomUUID(), type: "realtime.ready", occurredAt: new Date().toISOString(), payload: { userId: user.sub } }));

    socket.on("message", (data) => {
      void (async () => {
        let decoded: unknown;
        try { decoded = JSON.parse(data.toString()); } catch { decoded = null; }
        const parsed = incoming.safeParse(decoded);
        if (!parsed.success) return socket.send(JSON.stringify({ eventId: randomUUID(), type: "realtime.error", occurredAt: new Date().toISOString(), payload: { code: "INVALID_EVENT" } }));
        if (parsed.data.type === "presence.heartbeat") {
          await app.redis.set(`presence:${user.sub}`, "online", { EX: 60 });
          return;
        }
        const { conversationId, isTyping } = parsed.data.payload;
        const [membership] = await app.db.select().from(conversationMembers).where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.userId, user.sub))).limit(1);
        if (!membership) return;
        const typingKey = `typing:${conversationId}:${user.sub}`;
        if (isTyping) await app.redis.set(typingKey, "1", { EX: 10 });
        else await app.redis.del(typingKey);
        const audience = (await app.db.select({ userId: conversationMembers.userId }).from(conversationMembers).where(eq(conversationMembers.conversationId, conversationId))).map((m) => m.userId);
        const envelope = { eventId: randomUUID(), type: "typing.set", occurredAt: new Date().toISOString(), payload: { conversationId, userId: user.sub, isTyping } };
        await app.redis.publish("realtime", JSON.stringify({ audienceUserIds: audience, envelope }));
      })().catch((error) => request.log.warn({ error }, "Failed to process WebSocket event"));
    });
  });
};
