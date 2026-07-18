import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import multipart from "@fastify/multipart";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { groupMembers, images, users, groups } from "../db/schema.js";
import { AppError } from "../lib/errors.js";
import { mediaUrl } from "../lib/domain.js";

const idParam = z.object({ id: z.string().uuid() });
const groupParam = z.object({ groupId: z.string().uuid() });

const ALLOWED_IMAGE_CONTENT_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

async function readImageUpload(request: FastifyRequest): Promise<{ buffer: Buffer; contentType: string }> {
  let file;
  try {
    file = await request.file();
  } catch (error) {
    if ((error as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") throw new AppError(400, "FILE_TOO_LARGE", "Image must be 2MB or smaller");
    throw new AppError(400, "INVALID_UPLOAD", "Expected a multipart/form-data request");
  }
  if (!file) throw new AppError(400, "FILE_REQUIRED", "A file field is required");
  if (!ALLOWED_IMAGE_CONTENT_TYPES.has(file.mimetype)) throw new AppError(400, "INVALID_CONTENT_TYPE", "Image must be PNG, JPEG, or WEBP");
  let buffer: Buffer;
  try {
    buffer = await file.toBuffer();
  } catch (error) {
    if ((error as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") throw new AppError(400, "FILE_TOO_LARGE", "Image must be 2MB or smaller");
    throw error;
  }
  if (buffer.byteLength > MAX_IMAGE_BYTES) throw new AppError(400, "FILE_TOO_LARGE", "Image must be 2MB or smaller");
  return { buffer, contentType: file.mimetype };
}

async function requireGroupOwner(app: Parameters<FastifyPluginAsync>[0], groupId: string, userId: string) {
  const [membership] = await app.db.select().from(groupMembers).where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId))).limit(1);
  if (!membership) throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
  if (membership.role !== "owner") throw new AppError(403, "OWNER_REQUIRED", "Only the group owner can perform this action");
}

export const mediaRoutes: FastifyPluginAsync = async (app) => {
  await app.register(multipart, { limits: { fileSize: MAX_IMAGE_BYTES, files: 1 } });

  app.post("/users/me/avatar", { preHandler: app.authenticate }, async (request) => {
    const { buffer, contentType } = await readImageUpload(request);
    const avatarUrl = await app.db.transaction(async (tx) => {
      const [image] = await tx.insert(images).values({ contentType, bytes: buffer, byteSize: buffer.byteLength, createdBy: request.user.sub }).returning();
      await tx.update(users).set({ avatarImageId: image!.id }).where(eq(users.id, request.user.sub));
      return mediaUrl(image!.id);
    });
    return { avatarUrl };
  });

  app.delete("/users/me/avatar", { preHandler: app.authenticate }, async (request) => {
    await app.db.update(users).set({ avatarImageId: null }).where(eq(users.id, request.user.sub));
    return { avatarUrl: null };
  });

  app.post("/groups/:groupId/icon", { preHandler: app.authenticate }, async (request) => {
    const { groupId } = groupParam.parse(request.params);
    await requireGroupOwner(app, groupId, request.user.sub);
    const { buffer, contentType } = await readImageUpload(request);
    const iconUrl = await app.db.transaction(async (tx) => {
      const [image] = await tx.insert(images).values({ contentType, bytes: buffer, byteSize: buffer.byteLength, createdBy: request.user.sub }).returning();
      await tx.update(groups).set({ iconImageId: image!.id }).where(eq(groups.id, groupId));
      return mediaUrl(image!.id);
    });
    return { iconUrl };
  });

  app.get("/media/:id", async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const [image] = await app.db.select({ contentType: images.contentType, bytes: images.bytes }).from(images).where(eq(images.id, id)).limit(1);
    if (!image) throw new AppError(404, "IMAGE_NOT_FOUND", "Image not found");
    const etag = `"${id}"`;
    reply.header("Cache-Control", "public, max-age=31536000, immutable");
    reply.header("ETag", etag);
    if (request.headers["if-none-match"] === etag) return reply.status(304).send();
    reply.header("Content-Type", image.contentType);
    return reply.send(image.bytes);
  });
};
