import "@fastify/jwt";
import type { Database } from "../db/index.js";
import type { Config } from "../config.js";
import type pg from "pg";
import type { RedisClientType } from "redis";
import type { RealtimeHub } from "../realtime/hub.js";

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { sub: string; username: string };
    user: { sub: string; username: string };
  }
}

declare module "fastify" {
  interface FastifyInstance {
    config: Config;
    db: Database;
    pgPool: pg.Pool;
    redis: RedisClientType;
    redisSubscriber: RedisClientType;
    realtimeHub: RealtimeHub;
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}
