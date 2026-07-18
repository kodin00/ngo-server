import type { FastifyPluginAsync } from "fastify";
import argon2 from "argon2";
import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { credentials, refreshSessions, users } from "../db/schema.js";
import { AppError } from "../lib/errors.js";
import { hashToken, mediaUrl, newRefreshToken } from "../lib/domain.js";
import { rateLimit } from "../lib/rate-limit.js";

const credentialsBody = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(128),
  username: z.string().regex(/^[a-zA-Z0-9_]{3,32}$/),
});
const loginBody = z.object({ login: z.string().min(1).max(254), password: z.string().min(1).max(128) });
const tokenBody = z.object({ refreshToken: z.string().min(32) });

function publicUser(user: typeof users.$inferSelect) {
  return { id: user.id, email: user.email, username: user.username, avatarUrl: mediaUrl(user.avatarImageId), createdAt: user.createdAt.toISOString() };
}

export const authRoutes: FastifyPluginAsync = async (app) => {
  async function issue(user: typeof users.$inferSelect) {
    const refreshToken = newRefreshToken();
    const expiresAt = new Date(Date.now() + app.config.REFRESH_TOKEN_DAYS * 86_400_000);
    await app.db.insert(refreshSessions).values({ userId: user.id, tokenHash: hashToken(refreshToken), expiresAt });
    return {
      accessToken: app.jwt.sign({ sub: user.id, username: user.username }),
      refreshToken,
      expiresIn: app.config.ACCESS_TOKEN_TTL,
      user: publicUser(user),
    };
  }

  app.post("/register", { preHandler: rateLimit(app, "auth", 10, 60, (request) => {
    const body = request.body as { email?: unknown };
    return `${request.ip}:${typeof body?.email === "string" ? body.email.trim().toLowerCase() : "unknown"}`;
  }) }, async (request, reply) => {
    const body = credentialsBody.parse(request.body);
    const passwordHash = await argon2.hash(body.password, { type: argon2.argon2id });
    try {
      const user = await app.db.transaction(async (tx) => {
        const [created] = await tx.insert(users).values({ email: body.email.trim(), username: body.username.trim() }).returning();
        await tx.insert(credentials).values({ userId: created!.id, passwordHash });
        return created!;
      });
      return reply.status(201).send(await issue(user));
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw new AppError(409, "ACCOUNT_EXISTS", "Email or username is already in use");
      throw error;
    }
  });

  app.post("/login", { preHandler: rateLimit(app, "auth", 10, 60, (request) => {
    const body = request.body as { login?: unknown };
    return `${request.ip}:${typeof body?.login === "string" ? body.login.trim().toLowerCase() : "unknown"}`;
  }) }, async (request) => {
    const body = loginBody.parse(request.body);
    const normalized = body.login.toLowerCase();
    const [row] = await app.db.select({ user: users, passwordHash: credentials.passwordHash })
      .from(users).innerJoin(credentials, eq(credentials.userId, users.id))
      .where(or(sql`lower(${users.email}) = ${normalized}`, sql`lower(${users.username}) = ${normalized}`)).limit(1);
    if (!row || !(await argon2.verify(row.passwordHash, body.password))) throw new AppError(401, "INVALID_CREDENTIALS", "Email/username or password is incorrect");
    return issue(row.user);
  });

  app.post("/refresh", async (request) => {
    const body = tokenBody.parse(request.body);
    const hash = hashToken(body.refreshToken);
    return app.db.transaction(async (tx) => {
      const [session] = await tx.select().from(refreshSessions)
        .where(and(eq(refreshSessions.tokenHash, hash), isNull(refreshSessions.revokedAt), gt(refreshSessions.expiresAt, new Date())))
        .limit(1).for("update");
      if (!session) throw new AppError(401, "INVALID_REFRESH_TOKEN", "Refresh token is invalid or expired");
      const [user] = await tx.select().from(users).where(eq(users.id, session.userId)).limit(1);
      if (!user) throw new AppError(401, "INVALID_REFRESH_TOKEN", "Refresh token user no longer exists");
      const nextToken = newRefreshToken();
      const expiresAt = new Date(Date.now() + app.config.REFRESH_TOKEN_DAYS * 86_400_000);
      await tx.update(refreshSessions).set({ revokedAt: new Date() }).where(eq(refreshSessions.id, session.id));
      await tx.insert(refreshSessions).values({ userId: user.id, tokenHash: hashToken(nextToken), expiresAt });
      return { accessToken: app.jwt.sign({ sub: user.id, username: user.username }), refreshToken: nextToken, expiresIn: app.config.ACCESS_TOKEN_TTL, user: publicUser(user) };
    });
  });

  app.post("/logout", { preHandler: app.authenticate }, async (request, reply) => {
    const body = tokenBody.parse(request.body);
    await app.db.update(refreshSessions).set({ revokedAt: new Date() })
      .where(and(eq(refreshSessions.userId, request.user.sub), eq(refreshSessions.tokenHash, hashToken(body.refreshToken)), isNull(refreshSessions.revokedAt)));
    return reply.status(204).send();
  });
};
