import type { FastifyPluginAsync } from "fastify";
import { and, asc, desc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { conversationMembers, conversations, dmPairs, friendships, messages, users } from "../db/schema.js";
import { AppError } from "../lib/errors.js";
import { orderedPair, sanitizeContent, userSummaryDto } from "../lib/domain.js";
import { enqueue } from "../lib/outbox.js";
import { rateLimit } from "../lib/rate-limit.js";

const uuidParam = z.object({ id: z.string().uuid() });
const dmBody = z.object({ friendId: z.string().uuid() });
const messageBody = z.object({ clientMessageId: z.string().uuid(), content: z.string().min(1).max(4_000) });
const senderColumns = { id: users.id, username: users.username, avatarImageId: users.avatarImageId };

async function requireConversation(app: Parameters<FastifyPluginAsync>[0], conversationId: string, userId: string) {
  const [membership] = await app.db.select().from(conversationMembers).where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.userId, userId))).limit(1);
  if (!membership) throw new AppError(404, "CONVERSATION_NOT_FOUND", "Conversation not found");
}

function messageDto(row: { message: typeof messages.$inferSelect; sender: Pick<typeof users.$inferSelect, "id" | "username" | "avatarImageId"> }) {
  return { ...row.message, sequence: Number(row.message.sequence), createdAt: row.message.createdAt.toISOString(), sender: userSummaryDto(row.sender) };
}

export const messageRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  app.get("/dms", async (request) => {
    const memberships = await app.db.select({ conversationId: conversationMembers.conversationId }).from(conversationMembers).innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
      .where(and(eq(conversationMembers.userId, request.user.sub), eq(conversations.kind, "dm")));
    if (!memberships.length) return [];
    const ids = memberships.map((m) => m.conversationId);
    const members = await app.db.select({ conversationId: conversationMembers.conversationId, user: senderColumns })
      .from(conversationMembers).innerJoin(users, eq(users.id, conversationMembers.userId))
      .where(and(inArray(conversationMembers.conversationId, ids), sql`${conversationMembers.userId} <> ${request.user.sub}`));
    return members.map((m) => ({ id: m.conversationId, friend: userSummaryDto(m.user) }));
  });

  app.post("/dms", async (request, reply) => {
    const { friendId } = dmBody.parse(request.body);
    const [low, high] = orderedPair(request.user.sub, friendId);
    const [friend] = await app.db.select().from(friendships).where(and(eq(friendships.userLowId, low), eq(friendships.userHighId, high))).limit(1);
    if (!friend) throw new AppError(403, "FRIEND_REQUIRED", "Only accepted friends can start a DM");
    const [existing] = await app.db.select().from(dmPairs).where(and(eq(dmPairs.userLowId, low), eq(dmPairs.userHighId, high))).limit(1);
    if (existing) return { id: existing.conversationId, created: false };
    try {
      const result = await app.db.transaction(async (tx) => {
        const [conversation] = await tx.insert(conversations).values({ kind: "dm" }).returning();
        await tx.insert(conversationMembers).values([{ conversationId: conversation!.id, userId: low }, { conversationId: conversation!.id, userId: high }]);
        await tx.insert(dmPairs).values({ userLowId: low, userHighId: high, conversationId: conversation!.id });
        await enqueue(tx, "dm.created", [low, high], { conversationId: conversation!.id, memberIds: [low, high] });
        return { id: conversation!.id, created: true };
      });
      return reply.status(201).send(result);
    } catch (error) {
      if ((error as { code?: string }).code !== "23505") throw error;
      const [raced] = await app.db.select().from(dmPairs).where(and(eq(dmPairs.userLowId, low), eq(dmPairs.userHighId, high))).limit(1);
      if (!raced) throw error;
      return { id: raced.conversationId, created: false };
    }
  });

  app.get("/conversations/:id/messages", async (request) => {
    const { id } = uuidParam.parse(request.params);
    const query = z.object({ after: z.coerce.number().int().nonnegative().optional(), before: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }).parse(request.query);
    await requireConversation(app, id, request.user.sub);
    const conditions = [eq(messages.conversationId, id)];
    if (query.after !== undefined) conditions.push(gt(messages.sequence, query.after));
    if (query.before !== undefined) conditions.push(lt(messages.sequence, query.before));
    const newestFirst = query.after === undefined;
    const rows = await app.db.select({ message: messages, sender: senderColumns }).from(messages)
      .innerJoin(users, eq(users.id, messages.senderId)).where(and(...conditions)).orderBy(newestFirst ? desc(messages.sequence) : asc(messages.sequence)).limit(query.limit + 1);
    const hasMore = rows.length > query.limit;
    const page = rows.slice(0, query.limit);
    if (newestFirst) page.reverse();
    const cursorMessage = query.after !== undefined ? page.at(-1) : page[0];
    return { items: page.map(messageDto), hasMore, nextCursor: hasMore && cursorMessage ? String(cursorMessage.message.sequence) : null };
  });

  app.post("/conversations/:id/messages", { preHandler: rateLimit(app, "messages", 60, 60, (request) => request.user.sub) }, async (request, reply) => {
    const { id } = uuidParam.parse(request.params);
    const body = messageBody.parse(request.body);
    await requireConversation(app, id, request.user.sub);
    let content: string;
    try { content = sanitizeContent(body.content); } catch (error) { throw new AppError(400, "INVALID_MESSAGE", (error as Error).message); }
    const [duplicate] = await app.db.select({ message: messages, sender: senderColumns }).from(messages)
      .innerJoin(users, eq(users.id, messages.senderId)).where(and(eq(messages.senderId, request.user.sub), eq(messages.clientMessageId, body.clientMessageId))).limit(1);
    if (duplicate) return messageDto(duplicate);
    try {
      const result = await app.db.transaction(async (tx) => {
        const sequenceResult = await tx.execute(sql<{ next_sequence: string }>`UPDATE conversations SET next_sequence = next_sequence + 1 WHERE id = ${id} RETURNING next_sequence`);
        const sequence = Number(sequenceResult.rows[0]?.next_sequence);
        if (!sequence) throw new AppError(404, "CONVERSATION_NOT_FOUND", "Conversation not found");
        const [message] = await tx.insert(messages).values({ conversationId: id, senderId: request.user.sub, clientMessageId: body.clientMessageId, sequence, content }).returning();
        const [sender] = await tx.select(senderColumns).from(users).where(eq(users.id, request.user.sub)).limit(1);
        const audience = (await tx.select({ userId: conversationMembers.userId }).from(conversationMembers).where(eq(conversationMembers.conversationId, id))).map((m) => m.userId);
        const dto = messageDto({ message: message!, sender: sender! });
        await enqueue(tx, "message.created", audience, dto);
        return dto;
      });
      return reply.status(201).send(result);
    } catch (error) {
      if ((error as { code?: string }).code !== "23505") throw error;
      const [row] = await app.db.select({ message: messages, sender: senderColumns }).from(messages)
        .innerJoin(users, eq(users.id, messages.senderId)).where(and(eq(messages.senderId, request.user.sub), eq(messages.clientMessageId, body.clientMessageId))).limit(1);
      if (!row) throw error;
      return messageDto(row);
    }
  });
};
