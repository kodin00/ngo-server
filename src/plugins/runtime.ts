import fp from "fastify-plugin";
import jwt from "@fastify/jwt";
import { createClient, type RedisClientType } from "redis";
import type { Config } from "../config.js";
import { createDatabase, type Database } from "../db/index.js";
import { AppError } from "../lib/errors.js";
import { RealtimeHub } from "../realtime/hub.js";
import type pg from "pg";

export type RuntimeOverrides = { db?: Database; pool?: pg.Pool; redis?: RedisClientType; subscriber?: RedisClientType };

export const runtimePlugin = fp<{ config: Config; overrides?: RuntimeOverrides }>(async (app, options) => {
  const createdDb = options.overrides?.db ? undefined : createDatabase(options.config);
  const db = options.overrides?.db ?? createdDb!.db;
  const pool = options.overrides?.pool ?? createdDb!.pool;
  const redis = options.overrides?.redis ?? createClient({ url: options.config.REDIS_URL });
  const subscriber = options.overrides?.subscriber ?? redis.duplicate();
  redis.on("error", (error) => app.log.error({ error }, "Redis command connection error"));
  subscriber.on("error", (error) => app.log.error({ error }, "Redis subscriber connection error"));
  if (!redis.isOpen) await redis.connect();
  if (!subscriber.isOpen) await subscriber.connect();

  const hub = new RealtimeHub();
  await subscriber.subscribe("realtime", (message) => hub.publish(message));

  app.decorate("config", options.config);
  app.decorate("db", db);
  app.decorate("pgPool", pool);
  app.decorate("redis", redis);
  app.decorate("redisSubscriber", subscriber);
  app.decorate("realtimeHub", hub);
  await app.register(jwt, { secret: options.config.JWT_SECRET, sign: { expiresIn: options.config.ACCESS_TOKEN_TTL } });
  app.decorate("authenticate", async (request) => {
    try { await request.jwtVerify(); } catch { throw new AppError(401, "UNAUTHORIZED", "A valid access token is required"); }
  });

  app.addHook("onClose", async () => {
    await subscriber.unsubscribe("realtime").catch(() => undefined);
    if (!options.overrides?.subscriber) subscriber.destroy();
    if (!options.overrides?.redis) redis.destroy();
    if (!options.overrides?.pool && createdDb) await createdDb.pool.end();
  });
});
