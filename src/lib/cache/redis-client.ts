/**
 * Redis Client Configuration
 * Following ADR-0011: Server-Side Caching Strategy
 */

import Redis from "ioredis";
import { createLogger } from "@/lib/logger";
import { getRedisKeyPrefix } from "./redis-keys";

const logger = createLogger("redis-client");

let redis: Redis | null = null;
let redisWarningLogged = false;

/**
 * Get Redis client instance
 * Lazy initialization - only creates connection when needed
 */
export function getRedisClient(): Redis | null {
  // Check if Redis is enabled
  const redisUrl = process.env["REDIS_URL"];
  if (!redisUrl) {
    if (!redisWarningLogged) {
      logger.warn("Redis URL not configured, caching disabled");
      redisWarningLogged = true;
    }
    return null;
  }

  // Return existing client
  if (redis) {
    return redis;
  }

  try {
    // Create new Redis client. Every key lands under REDIS_KEY_PREFIX; pub/sub
    // channels and SCAN patterns take it from redis-keys.ts (IMP-073).
    redis = new Redis(redisUrl, {
      keyPrefix: getRedisKeyPrefix(),
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      lazyConnect: false,
      retryStrategy: (times) => {
        const delay = Math.min(times * 50, 2000);
        return delay;
      },
    });

    redis.on("error", (error) => {
      logger.error({ error }, "Redis connection error");
    });

    redis.on("connect", () => {
      logger.info("Redis connected successfully");
    });

    return redis;
  } catch (error) {
    logger.error({ error }, "Failed to initialize Redis client");
    return null;
  }
}

/** How long a polite goodbye may take before the socket is dropped. */
const QUIT_TIMEOUT_MS = 2_000;

/**
 * Closes the connection. A client that is not connected keeps trying to
 * connect, which holds the process open, so it is told to stop instead.
 */
export async function closeRedisConnection(): Promise<void> {
  const client = redis;
  redis = null;
  if (!client) return;
  if (client.status === "ready") {
    let timer: NodeJS.Timeout | undefined;
    const quit = client.quit().catch(() => undefined);
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, QUIT_TIMEOUT_MS);
    });
    await Promise.race([quit, timeout]);
    clearTimeout(timer);
  }
  client.disconnect();
}

/**
 * Check if Redis is available
 */
export function isRedisAvailable(): boolean {
  return redis !== null && redis.status === "ready";
}
