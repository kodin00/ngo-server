import type { FastifyPluginAsync } from "fastify";
import { AccessToken, TrackSource, WebhookReceiver } from "livekit-server-sdk";
import { and, count, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { channels, friendships, groupMembers, outboxEvents, privateCalls, users, voiceSessions, webhookEvents } from "../db/schema.js";
import { AppError } from "../lib/errors.js";
import { mediaUrl, orderedPair, roomName } from "../lib/domain.js";
import { enqueue } from "../lib/outbox.js";
import { rateLimit } from "../lib/rate-limit.js";
import { lockKeys } from "../services/locks.js";
import type { Transaction } from "../db/index.js";

const idParam = z.object({ id: z.string().uuid() });
const initiateBody = z.object({ calleeId: z.string().uuid() });

async function voiceToken(app: Parameters<FastifyPluginAsync>[0], userId: string, username: string, room: string) {
  const token = new AccessToken(app.config.LIVEKIT_API_KEY, app.config.LIVEKIT_API_SECRET, { identity: userId, name: username, ttl: 300 });
  token.addGrant({ roomJoin: true, room, canPublish: true, canPublishSources: [TrackSource.MICROPHONE], canSubscribe: true, canPublishData: false });
  return { url: app.config.LIVEKIT_PUBLIC_URL ?? app.config.LIVEKIT_URL, token: await token.toJwt(), roomName: room, expiresIn: 300 };
}

export const voiceRoutes: FastifyPluginAsync = async (app) => {
  app.post("/calls", { preHandler: [app.authenticate, rateLimit(app, "calls", 20, 60, (request) => request.user.sub)] }, async (request, reply) => {
    const { calleeId } = initiateBody.parse(request.body);
    if (calleeId === request.user.sub) throw new AppError(400, "SELF_CALL", "You cannot call yourself");
    const [low, high] = orderedPair(request.user.sub, calleeId);
    const [friend] = await app.db.select().from(friendships).where(and(eq(friendships.userLowId, low), eq(friendships.userHighId, high))).limit(1);
    if (!friend) throw new AppError(403, "FRIEND_REQUIRED", "Only accepted friends can be called");
    const id = crypto.randomUUID();
    const ringsUntil = new Date(Date.now() + app.config.CALL_RING_SECONDS * 1000);
    const call = await app.db.transaction(async (tx) => {
      await lockKeys(tx, [`user:${low}`, `user:${high}`]);
      const [busy] = await tx.select().from(privateCalls).where(and(
        inArray(privateCalls.status, ["ringing", "accepted"]),
        or(eq(privateCalls.callerId, request.user.sub), eq(privateCalls.calleeId, request.user.sub), eq(privateCalls.callerId, calleeId), eq(privateCalls.calleeId, calleeId)),
      )).limit(1);
      if (busy) throw new AppError(409, "USER_BUSY", "One of the participants is already in a call");
      const [voiceBusy] = await tx.select().from(voiceSessions).where(and(inArray(voiceSessions.userId, [request.user.sub, calleeId]), eq(voiceSessions.active, true))).limit(1);
      if (voiceBusy) throw new AppError(409, "USER_BUSY", "One of the participants is already in voice");
      const [created] = await tx.insert(privateCalls).values({ id, callerId: request.user.sub, calleeId, roomName: roomName("call", id), ringsUntil }).returning();
      await enqueue(tx, "call.ringing", [request.user.sub, calleeId], { call: created! });
      return created!;
    });
    return reply.status(201).send(call);
  });

  app.get("/calls", { preHandler: app.authenticate }, async (request) => {
    await expireCalls(app);
    return app.db.select().from(privateCalls).where(or(eq(privateCalls.callerId, request.user.sub), eq(privateCalls.calleeId, request.user.sub))).orderBy(sql`${privateCalls.createdAt} DESC`).limit(50);
  });

  app.post("/calls/:id/accept", { preHandler: app.authenticate }, async (request) => transition(app, request.user.sub, idParam.parse(request.params).id, "accepted"));
  app.post("/calls/:id/decline", { preHandler: app.authenticate }, async (request) => transition(app, request.user.sub, idParam.parse(request.params).id, "declined"));
  app.post("/calls/:id/cancel", { preHandler: app.authenticate }, async (request) => transition(app, request.user.sub, idParam.parse(request.params).id, "cancelled"));
  app.post("/calls/:id/end", { preHandler: app.authenticate }, async (request) => transition(app, request.user.sub, idParam.parse(request.params).id, "ended"));

  app.post("/calls/:id/token", { preHandler: app.authenticate }, async (request) => {
    const { id } = idParam.parse(request.params);
    const [call] = await app.db.select().from(privateCalls).where(eq(privateCalls.id, id)).limit(1);
    if (!call || (call.callerId !== request.user.sub && call.calleeId !== request.user.sub)) throw new AppError(404, "CALL_NOT_FOUND", "Call not found");
    if (call.status !== "accepted") throw new AppError(409, "CALL_NOT_ACCEPTED", "Call must be accepted before joining");
    await reserveSession(app, request.user.sub, "private_call", call.id, call.roomName);
    return voiceToken(app, request.user.sub, request.user.username, call.roomName);
  });

  app.post("/voice/channels/:id/token", { preHandler: app.authenticate }, async (request) => {
    const { id } = idParam.parse(request.params);
    const [channel] = await app.db.select().from(channels).where(and(eq(channels.id, id), eq(channels.kind, "voice"))).limit(1);
    if (!channel?.voiceRoomName) throw new AppError(404, "VOICE_CHANNEL_NOT_FOUND", "Voice channel not found");
    const [member] = await app.db.select().from(groupMembers).where(and(eq(groupMembers.groupId, channel.groupId), eq(groupMembers.userId, request.user.sub))).limit(1);
    if (!member) throw new AppError(404, "VOICE_CHANNEL_NOT_FOUND", "Voice channel not found");
    await reserveSession(app, request.user.sub, "channel", channel.id, channel.voiceRoomName, app.config.VOICE_CHANNEL_CAPACITY, async (tx) => {
      const [currentMember] = await tx.select().from(groupMembers).where(and(eq(groupMembers.groupId, channel.groupId), eq(groupMembers.userId, request.user.sub))).limit(1);
      const [currentChannel] = await tx.select().from(channels).where(and(eq(channels.id, channel.id), eq(channels.kind, "voice"))).limit(1);
      if (!currentMember || !currentChannel) throw new AppError(404, "VOICE_CHANNEL_NOT_FOUND", "Voice channel not found");
    });
    return voiceToken(app, request.user.sub, request.user.username, channel.voiceRoomName);
  });

  app.post("/voice/leave", { preHandler: app.authenticate }, async (request, reply) => {
    await app.db.update(voiceSessions).set({ active: false, leftAt: new Date() }).where(and(eq(voiceSessions.userId, request.user.sub), eq(voiceSessions.active, true)));
    return reply.status(204).send();
  });

  app.get("/voice/presence", { preHandler: app.authenticate }, async (request) => {
    const memberGroups = await app.db.select({ groupId: groupMembers.groupId }).from(groupMembers).where(eq(groupMembers.userId, request.user.sub));
    const groupIds = memberGroups.map((member) => member.groupId);
    const rows = groupIds.length ? await app.db.select({ channelId: channels.id, userId: users.id, username: users.username, avatarImageId: users.avatarImageId })
      .from(voiceSessions)
      .innerJoin(channels, eq(channels.id, voiceSessions.targetId))
      .innerJoin(users, eq(users.id, voiceSessions.userId))
      .where(and(eq(voiceSessions.targetKind, "channel"), eq(voiceSessions.active, true), eq(channels.kind, "voice"), inArray(channels.groupId, groupIds))) : [];
    const byChannel = new Map<string, Map<string, { username: string; avatarImageId: string | null }>>();
    for (const row of rows) {
      if (!byChannel.has(row.channelId)) byChannel.set(row.channelId, new Map());
      byChannel.get(row.channelId)!.set(row.userId, { username: row.username, avatarImageId: row.avatarImageId });
    }
    return {
      channels: [...byChannel.entries()].map(([channelId, participants]) => ({
        channelId,
        participants: [...participants.entries()].map(([id, info]) => ({ id, username: info.username, avatarUrl: mediaUrl(info.avatarImageId) })),
      })),
    };
  });

  const receiver = new WebhookReceiver(app.config.LIVEKIT_API_KEY, app.config.LIVEKIT_API_SECRET);
  app.addContentTypeParser("application/webhook+json", { parseAs: "string" }, (_request, body, done) => done(null, body));
  app.post("/livekit/webhook", async (request, reply) => {
    const raw = typeof request.body === "string" ? request.body : "";
    type ReceivedEvent = { id: string; event: string; createdAt: bigint; room?: { name: string }; participant?: { identity: string }; toJson?: () => unknown };
    let event: ReceivedEvent;
    try { event = await receiver.receive(raw, request.headers.authorization) as unknown as ReceivedEvent; } catch { throw new AppError(401, "INVALID_WEBHOOK", "Webhook signature is invalid"); }
    const eventId = event.id ?? `${event.event}:${event.createdAt ?? Date.now()}:${event.room?.name ?? ""}:${event.participant?.identity ?? ""}`;
    await app.db.transaction(async (tx) => {
      const payload = event.toJson ? event.toJson() : JSON.parse(raw);
      const [inserted] = await tx.insert(webhookEvents).values({ id: eventId, event: event.event ?? "unknown", payload }).onConflictDoNothing().returning();
      if (!inserted) return;
      if (event.participant?.identity && event.room?.name) {
        const [session] = await tx.select().from(voiceSessions).where(and(eq(voiceSessions.userId, event.participant.identity), eq(voiceSessions.roomName, event.room.name), eq(voiceSessions.active, true))).limit(1);
        if (event.event === "participant_joined") {
          if (!session) {
            await tx.insert(outboxEvents).values({ type: "livekit.participant.remove", audienceUserIds: [], payload: { roomName: event.room.name, userId: event.participant.identity } });
          } else {
            await tx.update(voiceSessions).set({ confirmedAt: new Date() }).where(eq(voiceSessions.id, session.id));
          }
        }
        if (event.event === "participant_left") {
          await tx.update(voiceSessions).set({ active: false, leftAt: new Date() }).where(and(eq(voiceSessions.userId, event.participant.identity), eq(voiceSessions.roomName, event.room.name), eq(voiceSessions.active, true)));
          if (session?.targetKind === "private_call") {
            const [endedCall] = await tx.update(privateCalls).set({ status: "ended", endedAt: new Date(), updatedAt: new Date() })
              .where(and(eq(privateCalls.id, session.targetId), eq(privateCalls.status, "accepted"))).returning();
            if (endedCall) {
              await tx.update(voiceSessions).set({ active: false, leftAt: new Date() }).where(and(eq(voiceSessions.targetKind, "private_call"), eq(voiceSessions.targetId, endedCall.id), eq(voiceSessions.active, true)));
              await enqueue(tx, "call.ended", [endedCall.callerId, endedCall.calleeId], { call: endedCall, reason: "participant_left" });
            }
          }
        }
        let audience = [event.participant.identity];
        if (session?.targetKind === "private_call") {
          const [call] = await tx.select().from(privateCalls).where(eq(privateCalls.id, session.targetId)).limit(1);
          if (call) audience = [call.callerId, call.calleeId];
        } else if (session?.targetKind === "channel") {
          const [channel] = await tx.select().from(channels).where(eq(channels.id, session.targetId)).limit(1);
          if (channel) audience = (await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(eq(groupMembers.groupId, channel.groupId))).map((member) => member.userId);
        }
        const channelId = session?.targetKind === "channel" ? session.targetId : null;
        const [participantUser] = await tx.select({ username: users.username, avatarImageId: users.avatarImageId }).from(users).where(eq(users.id, event.participant.identity)).limit(1);
        await tx.insert(outboxEvents).values({
          type: `voice.${event.event}`,
          audienceUserIds: [...new Set(audience)],
          payload: {
            roomName: event.room.name, channelId, userId: event.participant.identity,
            username: participantUser?.username ?? event.participant.identity,
            avatarUrl: mediaUrl(participantUser?.avatarImageId),
          },
        });
      }
    });
    return reply.status(204).send();
  });
};

async function reserveSession(app: Parameters<FastifyPluginAsync>[0], userId: string, targetKind: "private_call" | "channel", targetId: string, room: string, capacity?: number, validate?: (tx: Transaction) => Promise<void>) {
  try {
    return await app.db.transaction(async (tx) => {
      await lockKeys(tx, [`room:${room}`, `user:${userId}`]);
      if (validate) await validate(tx);
      const [existing] = await tx.select().from(voiceSessions).where(and(eq(voiceSessions.userId, userId), eq(voiceSessions.active, true))).limit(1);
      if (existing) {
        if (existing.targetKind === targetKind && existing.targetId === targetId) return existing;
        throw new AppError(409, "ALREADY_IN_VOICE", "Leave the current voice room before joining another");
      }
      if (capacity !== undefined) {
        const [occupancy] = await tx.select({ value: count() }).from(voiceSessions).where(and(eq(voiceSessions.roomName, room), eq(voiceSessions.active, true)));
        if ((occupancy?.value ?? 0) >= capacity) throw new AppError(409, "CHANNEL_FULL", "Voice channel is full");
      }
      const [created] = await tx.insert(voiceSessions).values({ userId, targetKind, targetId, roomName: room }).returning();
      return created!;
    });
  } catch (error) {
    if ((error as { code?: string }).code === "23505") throw new AppError(409, "ALREADY_IN_VOICE", "Leave the current voice room before joining another");
    throw error;
  }
}

async function transition(app: Parameters<FastifyPluginAsync>[0], userId: string, id: string, next: "accepted" | "declined" | "cancelled" | "ended") {
  return app.db.transaction(async (tx) => {
    const [candidate] = await tx.select().from(privateCalls).where(eq(privateCalls.id, id)).limit(1);
    if (!candidate || (candidate.callerId !== userId && candidate.calleeId !== userId)) throw new AppError(404, "CALL_NOT_FOUND", "Call not found");
    await lockKeys(tx, [`user:${candidate.callerId}`, `user:${candidate.calleeId}`]);
    const [call] = await tx.select().from(privateCalls).where(eq(privateCalls.id, id)).limit(1).for("update");
    if (!call || (call.callerId !== userId && call.calleeId !== userId)) throw new AppError(404, "CALL_NOT_FOUND", "Call not found");
    if (call.status === "ringing" && call.ringsUntil <= new Date()) {
      throw new AppError(409, "CALL_EXPIRED", "The call is no longer ringing");
    }
    const allowed = next === "accepted" || next === "declined" ? call.status === "ringing" && call.calleeId === userId
      : next === "cancelled" ? call.status === "ringing" && call.callerId === userId
      : call.status === "accepted";
    if (!allowed) throw new AppError(409, "INVALID_CALL_STATE", `Call cannot be ${next} by this user`);
    if (next === "accepted") {
      const [busy] = await tx.select().from(voiceSessions).where(and(inArray(voiceSessions.userId, [call.callerId, call.calleeId]), eq(voiceSessions.active, true))).limit(1);
      if (busy) throw new AppError(409, "USER_BUSY", "One of the participants is already in voice");
    }
    const now = new Date();
    const [updated] = await tx.update(privateCalls).set({ status: next, updatedAt: now, ...(next === "accepted" ? { answeredAt: now } : {}), ...(next === "ended" ? { endedAt: now } : {}) }).where(eq(privateCalls.id, id)).returning();
    if (next === "ended") await tx.update(voiceSessions).set({ active: false, leftAt: now }).where(and(eq(voiceSessions.targetKind, "private_call"), eq(voiceSessions.targetId, id), eq(voiceSessions.active, true)));
    await enqueue(tx, `call.${next}`, [call.callerId, call.calleeId], { call: updated! });
    return updated!;
  });
}


async function expireCalls(app: Parameters<FastifyPluginAsync>[0]) {
  const expired = await app.db.update(privateCalls).set({ status: "missed", updatedAt: new Date() }).where(and(eq(privateCalls.status, "ringing"), sql`${privateCalls.ringsUntil} < now()`)).returning();
  for (const call of expired) await app.db.insert(outboxEvents).values({ type: "call.missed", audienceUserIds: [call.callerId, call.calleeId], payload: { call } });
}
