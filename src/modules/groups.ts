import type { FastifyPluginAsync } from "fastify";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { channels, conversationMembers, conversations, friendships, groupMembers, groups, outboxEvents, users, voiceSessions } from "../db/schema.js";
import { AppError } from "../lib/errors.js";
import { mediaUrl, orderedPair, roomName, userSummaryDto } from "../lib/domain.js";
import { enqueue } from "../lib/outbox.js";
import { lockKeys } from "../services/locks.js";

const groupBody = z.object({ name: z.string().trim().min(1).max(80) });
const channelBody = z.object({ name: z.string().trim().regex(/^[a-zA-Z0-9 _-]{1,64}$/), kind: z.enum(["text", "voice"]) });
const userBody = z.object({ userId: z.string().uuid() });
const idParam = z.object({ id: z.string().uuid() });
const groupParam = z.object({ groupId: z.string().uuid() });

// `ownerId` identifies the group owner/admin; clients gate icon-edit (and other owner-only) UI on `ownerId === currentUserId`.
function groupDto(group: typeof groups.$inferSelect) {
  const { iconImageId, ...rest } = group;
  return { ...rest, iconUrl: mediaUrl(iconImageId) };
}

async function requireMember(app: Parameters<FastifyPluginAsync>[0], groupId: string, userId: string, owner = false) {
  const [membership] = await app.db.select().from(groupMembers).where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId))).limit(1);
  if (!membership) throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
  if (owner && membership.role !== "owner") throw new AppError(403, "OWNER_REQUIRED", "Only the group owner can perform this action");
  return membership;
}

export const groupRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  app.get("/groups", async (request) => {
    const rows = await app.db.select({ id: groups.id, name: groups.name, ownerId: groups.ownerId, iconImageId: groups.iconImageId, createdAt: groups.createdAt })
      .from(groups).innerJoin(groupMembers, eq(groupMembers.groupId, groups.id)).where(eq(groupMembers.userId, request.user.sub));
    return rows.map((row) => ({ id: row.id, name: row.name, ownerId: row.ownerId, createdAt: row.createdAt, iconUrl: mediaUrl(row.iconImageId) }));
  });

  app.get("/groups/:id", async (request) => {
    const { id } = idParam.parse(request.params);
    await requireMember(app, id, request.user.sub);
    const [group] = await app.db.select().from(groups).where(eq(groups.id, id)).limit(1);
    const groupChannels = await app.db.select().from(channels).where(eq(channels.groupId, id));
    const members = await app.db.select({ id: users.id, username: users.username, avatarImageId: users.avatarImageId, role: groupMembers.role, joinedAt: groupMembers.joinedAt })
      .from(groupMembers).innerJoin(users, eq(users.id, groupMembers.userId)).where(eq(groupMembers.groupId, id));
    return {
      ...groupDto(group!),
      channels: groupChannels,
      members: members.map((member) => ({ ...userSummaryDto(member), role: member.role, joinedAt: member.joinedAt })),
    };
  });

  app.post("/groups", async (request, reply) => {
    const body = groupBody.parse(request.body);
    const created = await app.db.transaction(async (tx) => {
      const [group] = await tx.insert(groups).values({ name: body.name, ownerId: request.user.sub }).returning();
      await tx.insert(groupMembers).values({ groupId: group!.id, userId: request.user.sub, role: "owner" });
      const [conversation] = await tx.insert(conversations).values({ kind: "channel" }).returning();
      await tx.insert(conversationMembers).values({ conversationId: conversation!.id, userId: request.user.sub });
      const [general] = await tx.insert(channels).values({ groupId: group!.id, name: "general", kind: "text", conversationId: conversation!.id }).returning();
      const [lobby] = await tx.insert(channels).values({ groupId: group!.id, name: "Lobby", kind: "voice", voiceRoomName: roomName("channel", group!.id + ":lobby") }).returning();
      await enqueue(tx, "group.created", [request.user.sub], { group: groupDto(group!), channels: [general!, lobby!] });
      return { ...groupDto(group!), channels: [general!, lobby!] };
    });
    return reply.status(201).send(created);
  });

  app.post("/groups/:id/members", async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const { userId } = userBody.parse(request.body);
    await requireMember(app, id, request.user.sub, true);
    const [low, high] = orderedPair(request.user.sub, userId);
    const [friend] = await app.db.select().from(friendships).where(and(eq(friendships.userLowId, low), eq(friendships.userHighId, high))).limit(1);
    if (!friend) throw new AppError(403, "FRIEND_REQUIRED", "Only accepted friends can be added");
    const result = await app.db.transaction(async (tx) => {
      const [member] = await tx.insert(groupMembers).values({ groupId: id, userId }).onConflictDoNothing().returning();
      if (!member) throw new AppError(409, "ALREADY_MEMBER", "User is already a member");
      const textChannels = await tx.select({ conversationId: channels.conversationId }).from(channels).where(and(eq(channels.groupId, id), eq(channels.kind, "text")));
      if (textChannels.length) await tx.insert(conversationMembers).values(textChannels.flatMap((c) => c.conversationId ? [{ conversationId: c.conversationId, userId }] : [])).onConflictDoNothing();
      const audience = (await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(eq(groupMembers.groupId, id))).map((m) => m.userId);
      await enqueue(tx, "group.member_added", audience, { groupId: id, userId });
      return member;
    });
    return reply.status(201).send(result);
  });

  app.delete("/groups/:id/members/:userId", async (request, reply) => {
    const { id, userId } = z.object({ id: z.string().uuid(), userId: z.string().uuid() }).parse(request.params);
    await requireMember(app, id, request.user.sub, true);
    if (userId === request.user.sub) throw new AppError(400, "OWNER_CANNOT_LEAVE", "The owner cannot remove themself");
    await app.db.transaction(async (tx) => {
      await lockKeys(tx, [`user:${userId}`]);
      const allChannels = await tx.select({ id: channels.id, kind: channels.kind, conversationId: channels.conversationId, voiceRoomName: channels.voiceRoomName }).from(channels).where(eq(channels.groupId, id));
      await lockKeys(tx, allChannels.flatMap((channel) => channel.voiceRoomName ? [`room:${channel.voiceRoomName}`] : []));
      const textChannels = allChannels.filter((channel) => channel.kind === "text");
      const conversationIds = textChannels.flatMap((c) => c.conversationId ? [c.conversationId] : []);
      if (conversationIds.length) await tx.delete(conversationMembers).where(and(eq(conversationMembers.userId, userId), inArray(conversationMembers.conversationId, conversationIds)));
      const channelIds = allChannels.map((channel) => channel.id);
      const activeVoice = channelIds.length ? await tx.select().from(voiceSessions).where(and(
        eq(voiceSessions.userId, userId), eq(voiceSessions.targetKind, "channel"), eq(voiceSessions.active, true), inArray(voiceSessions.targetId, channelIds),
      )) : [];
      if (activeVoice.length) {
        await tx.update(voiceSessions).set({ active: false, leftAt: new Date() }).where(inArray(voiceSessions.id, activeVoice.map((session) => session.id)));
        await tx.insert(outboxEvents).values(activeVoice.map((session) => ({
          type: "livekit.participant.remove", audienceUserIds: [], payload: { roomName: session.roomName, userId },
        })));
      }
      const [removed] = await tx.delete(groupMembers).where(and(eq(groupMembers.groupId, id), eq(groupMembers.userId, userId))).returning();
      if (!removed) throw new AppError(404, "MEMBER_NOT_FOUND", "Group member not found");
      const audience = (await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(eq(groupMembers.groupId, id))).map((m) => m.userId);
      await enqueue(tx, "group.member_removed", [...audience, userId], { groupId: id, userId });
    });
    return reply.status(204).send();
  });

  app.post("/groups/:groupId/channels", async (request, reply) => {
    const { groupId } = groupParam.parse(request.params);
    const body = channelBody.parse(request.body);
    await requireMember(app, groupId, request.user.sub, true);
    try {
      const channel = await app.db.transaction(async (tx) => {
        let conversationId: string | undefined;
        if (body.kind === "text") {
          const [conversation] = await tx.insert(conversations).values({ kind: "channel" }).returning();
          conversationId = conversation!.id;
          const members = await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(eq(groupMembers.groupId, groupId));
          await tx.insert(conversationMembers).values(members.map((m) => ({ conversationId: conversation!.id, userId: m.userId })));
        }
        const [created] = await tx.insert(channels).values({
          groupId, name: body.name, kind: body.kind,
          ...(conversationId ? { conversationId } : { voiceRoomName: roomName("channel", `${groupId}:${body.name.toLowerCase()}`) }),
        }).returning();
        const audience = (await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(eq(groupMembers.groupId, groupId))).map((m) => m.userId);
        await enqueue(tx, "channel.created", audience, { channel: created! });
        return created!;
      });
      return reply.status(201).send(channel);
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw new AppError(409, "CHANNEL_EXISTS", "A channel with this name already exists");
      throw error;
    }
  });

  app.delete("/channels/:id", async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const [channel] = await app.db.select().from(channels).where(eq(channels.id, id)).limit(1);
    if (!channel) throw new AppError(404, "CHANNEL_NOT_FOUND", "Channel not found");
    await requireMember(app, channel.groupId, request.user.sub, true);
    await app.db.transaction(async (tx) => {
      if (channel.kind === "voice" && channel.voiceRoomName) {
        await lockKeys(tx, [`room:${channel.voiceRoomName}`]);
        await tx.update(voiceSessions).set({ active: false, leftAt: new Date() }).where(and(eq(voiceSessions.targetKind, "channel"), eq(voiceSessions.targetId, id), eq(voiceSessions.active, true)));
        await tx.insert(outboxEvents).values({ type: "livekit.room.delete", audienceUserIds: [], payload: { roomName: channel.voiceRoomName } });
      }
      await tx.delete(channels).where(eq(channels.id, id));
      if (channel.conversationId) await tx.delete(conversations).where(eq(conversations.id, channel.conversationId));
      const audience = (await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(eq(groupMembers.groupId, channel.groupId))).map((m) => m.userId);
      await enqueue(tx, "channel.deleted", audience, { channelId: id, groupId: channel.groupId });
    });
    return reply.status(204).send();
  });
};
