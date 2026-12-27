/**
 * Development may run without Redis (production refuses to start without it).
 * Nothing can be subscribed to a canvas channel then, so a publish job has
 * nothing to do and must not fail until it is a dead letter.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const redis = vi.hoisted(() => ({
  client: null as null | { publish: ReturnType<typeof vi.fn> },
}));
vi.mock("@/lib/cache/redis-client", () => ({
  getRedisClient: () => redis.client,
}));

import {
  createCanvasEventHandler,
  createCanvasRestoreEventHandler,
} from "@/lib/collaboration/event-outbox-handler";

const event = {
  id: "clevent12345678901234567890",
  sequence: 42n,
  canvasId: "clcanvas123456789012345678",
  actorId: "user-1",
  entityId: "clitem12345678901234567890",
  entityVersion: 3,
  permissionScope: "VIEW",
  schemaVersion: 1,
  createdAt: new Date("2026-07-28T20:00:00.000Z"),
};

afterEach(() => {
  redis.client = null;
  vi.unstubAllEnvs();
});

describe.each([
  ["canvas.event.publish", createCanvasEventHandler, "updated"],
  ["canvas.restore.publish", createCanvasRestoreEventHandler, "restored"],
] as const)("%s", (_type, createHandler, operation) => {
  const run = () =>
    createHandler({
      canvasEvent: {
        findUnique: vi.fn().mockResolvedValue({ ...event, operation }),
      },
      itemPlacement: { findMany: vi.fn().mockResolvedValue([]) },
    } as never)({
      id: "cljob123456789012345678901",
      payload: { eventId: event.id },
    } as never);

  it("completes when development has no Redis", async () => {
    vi.stubEnv("REDIS_URL", "");
    await expect(run()).resolves.toBeUndefined();
  });

  it("still fails, to be tried again, when a configured Redis is unavailable", async () => {
    vi.stubEnv("REDIS_URL", "redis://127.0.0.1:6379");
    await expect(run()).rejects.toThrow("Redis is unavailable");
  });

  it("still fails in production without Redis", async () => {
    vi.stubEnv("REDIS_URL", "");
    vi.stubEnv("NODE_ENV", "production");
    await expect(run()).rejects.toThrow("Redis is unavailable");
  });

  it("publishes when Redis is there", async () => {
    vi.stubEnv("REDIS_URL", "redis://127.0.0.1:6379");
    redis.client = { publish: vi.fn().mockResolvedValue(1) };
    await run();
    expect(redis.client.publish).toHaveBeenCalledTimes(1);
  });
});
