import type { FastifyInstance, FastifyRequest } from "fastify";
import { AppError } from "./errors.js";

export function rateLimit(app: FastifyInstance, scope: string, limit: number, windowSeconds: number, identity?: (request: FastifyRequest) => string) {
  return async (request: FastifyRequest) => {
    const key = `rate:${scope}:${identity?.(request) ?? request.ip}:${Math.floor(Date.now() / (windowSeconds * 1000))}`;
    const count = await app.redis.incr(key);
    if (count === 1) await app.redis.expire(key, windowSeconds + 1);
    if (count > limit) throw new AppError(429, "RATE_LIMITED", "Too many requests; try again later", { retryAfterSeconds: windowSeconds });
  };
}
