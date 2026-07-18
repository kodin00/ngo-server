import type { FastifyPluginAsync } from "fastify";
import { and, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { friendRequests, friendships, users } from "../db/schema.js";
import { AppError } from "../lib/errors.js";
import { orderedPair, userSummaryDto } from "../lib/domain.js";
import { enqueue } from "../lib/outbox.js";

const uuidParam = z.object({ id: z.string().uuid() });
const friendBody = z.object({ username: z.string().min(3).max(32) });

export const friendRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  app.get("/users", async (request) => {
    const { q } = z.object({ q: z.string().min(1).max(32) }).parse(request.query);
    const rows = await app.db.select({ id: users.id, username: users.username, avatarImageId: users.avatarImageId }).from(users)
      .where(and(ilike(users.username, `${q}%`), sql`${users.id} <> ${request.user.sub}`)).limit(20);
    return rows.map(userSummaryDto);
  });

  app.get("/friends", async (request) => {
    const rows = await app.db.select().from(friendships)
      .where(or(eq(friendships.userLowId, request.user.sub), eq(friendships.userHighId, request.user.sub)));
    const ids = rows.map((r) => r.userLowId === request.user.sub ? r.userHighId : r.userLowId);
    const friendUsers = ids.length
      ? (await app.db.select({ id: users.id, username: users.username, avatarImageId: users.avatarImageId }).from(users).where(inArray(users.id, ids))).map(userSummaryDto)
      : [];
    const requests = await app.db.select({ request: friendRequests, user: users })
      .from(friendRequests).innerJoin(users, or(eq(users.id, friendRequests.senderId), eq(users.id, friendRequests.receiverId)))
      .where(and(or(eq(friendRequests.senderId, request.user.sub), eq(friendRequests.receiverId, request.user.sub)), eq(friendRequests.status, "pending"), sql`${users.id} <> ${request.user.sub}`));
    return {
      friends: friendUsers,
      incoming: requests.filter((r) => r.request.receiverId === request.user.sub).map((r) => ({ ...r.request, user: userSummaryDto(r.user) })),
      outgoing: requests.filter((r) => r.request.senderId === request.user.sub).map((r) => ({ ...r.request, user: userSummaryDto(r.user) })),
    };
  });

  app.post("/friends/requests", async (request, reply) => {
    const body = friendBody.parse(request.body);
    const [receiver] = await app.db.select().from(users).where(sql`lower(${users.username}) = ${body.username.toLowerCase()}`).limit(1);
    if (!receiver) throw new AppError(404, "USER_NOT_FOUND", "User not found");
    if (receiver.id === request.user.sub) throw new AppError(400, "SELF_FRIEND_REQUEST", "You cannot add yourself");
    const [low, high] = orderedPair(request.user.sub, receiver.id);
    const [existingFriend] = await app.db.select().from(friendships).where(and(eq(friendships.userLowId, low), eq(friendships.userHighId, high))).limit(1);
    if (existingFriend) throw new AppError(409, "ALREADY_FRIENDS", "You are already friends");
    try {
      const created = await app.db.transaction(async (tx) => {
        const [row] = await tx.insert(friendRequests).values({ senderId: request.user.sub, receiverId: receiver.id }).returning();
        await enqueue(tx, "friend.requested", [receiver.id, request.user.sub], { requestId: row!.id, senderId: request.user.sub, receiverId: receiver.id });
        return row!;
      });
      return reply.status(201).send(created);
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw new AppError(409, "REQUEST_EXISTS", "A pending friend request already exists");
      throw error;
    }
  });

  app.post("/friends/requests/:id/accept", async (request) => transition(request.user.sub, uuidParam.parse(request.params).id, "accepted"));
  app.post("/friends/requests/:id/decline", async (request) => transition(request.user.sub, uuidParam.parse(request.params).id, "declined"));
  app.post("/friends/requests/:id/cancel", async (request) => transition(request.user.sub, uuidParam.parse(request.params).id, "cancelled"));

  async function transition(userId: string, id: string, status: "accepted" | "declined" | "cancelled") {
    return app.db.transaction(async (tx) => {
      const [row] = await tx.select().from(friendRequests).where(and(eq(friendRequests.id, id), eq(friendRequests.status, "pending"))).limit(1).for("update");
      if (!row) throw new AppError(404, "REQUEST_NOT_FOUND", "Pending friend request not found");
      const authorized = status === "cancelled" ? row.senderId === userId : row.receiverId === userId;
      if (!authorized) throw new AppError(403, "FORBIDDEN", "You cannot perform this action");
      const [updated] = await tx.update(friendRequests).set({ status, updatedAt: new Date() }).where(eq(friendRequests.id, id)).returning();
      if (status === "accepted") {
        const [low, high] = orderedPair(row.senderId, row.receiverId);
        await tx.insert(friendships).values({ userLowId: low, userHighId: high }).onConflictDoNothing();
      }
      await enqueue(tx, `friend.${status}`, [row.senderId, row.receiverId], { requestId: id, senderId: row.senderId, receiverId: row.receiverId });
      return updated!;
    });
  }
};
