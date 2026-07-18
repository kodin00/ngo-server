import Fastify from "fastify";
import type { Config } from "./config.js";
import { installErrorHandler } from "./lib/errors.js";
import { runtimePlugin, type RuntimeOverrides } from "./plugins/runtime.js";
import { authRoutes } from "./modules/auth.js";
import { friendRoutes } from "./modules/friends.js";
import { groupRoutes } from "./modules/groups.js";
import { mediaRoutes } from "./modules/media.js";
import { messageRoutes } from "./modules/messages.js";
import { voiceRoutes } from "./modules/voice.js";
import { realtimeRoutes } from "./modules/realtime.js";

export async function buildApp(config: Config, overrides?: RuntimeOverrides) {
  const app = Fastify({ logger: config.NODE_ENV !== "test", trustProxy: false, bodyLimit: 64 * 1024 });
  installErrorHandler(app);
  await app.register(runtimePlugin, { config, ...(overrides ? { overrides } : {}) });
  app.get("/health/live", async () => ({ status: "ok" }));
  app.get("/health/ready", async (_request, reply) => {
    try {
      await app.pgPool.query("select 1");
      await app.redis.ping();
      return { status: "ready" };
    } catch {
      return reply.status(503).send({ code: "NOT_READY", message: "A required dependency is unavailable" });
    }
  });
  await app.register(authRoutes, { prefix: "/v1/auth" });
  await app.register(friendRoutes, { prefix: "/v1" });
  await app.register(groupRoutes, { prefix: "/v1" });
  await app.register(mediaRoutes, { prefix: "/v1" });
  await app.register(messageRoutes, { prefix: "/v1" });
  await app.register(voiceRoutes, { prefix: "/v1" });
  await app.register(realtimeRoutes, { prefix: "/v1" });
  await app.ready();
  return app;
}
