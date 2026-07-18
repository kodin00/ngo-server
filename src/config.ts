import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  JWT_SECRET: z.string().min(32),
  LIVEKIT_URL: z.string().url(),
  LIVEKIT_PUBLIC_URL: z.string().url().optional(),
  LIVEKIT_API_URL: z.string().url().optional(),
  LIVEKIT_API_KEY: z.string().min(1),
  LIVEKIT_API_SECRET: z.string().min(1),
  ACCESS_TOKEN_TTL: z.string().default("15m"),
  REFRESH_TOKEN_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  CALL_RING_SECONDS: z.coerce.number().int().min(10).max(120).default(45),
  VOICE_CHANNEL_CAPACITY: z.coerce.number().int().min(2).max(100).default(25),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid environment: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", ")}`);
  }
  return parsed.data;
}

export function liveKitApiUrl(config: Config): string {
  if (config.LIVEKIT_API_URL) return config.LIVEKIT_API_URL;
  return config.LIVEKIT_URL.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
}
