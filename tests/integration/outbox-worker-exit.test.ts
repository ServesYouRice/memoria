/**
 * The outbox worker must end by itself after SIGTERM, also once a job has
 * opened its Redis connection. Needs TEST_DATABASE_URL and a Redis at
 * TEST_REDIS_URL (default redis://127.0.0.1:6379).
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";

const REDIS_URL = process.env.TEST_REDIS_URL || "redis://127.0.0.1:6379";
/** Nothing listens on the discard port. */
const REDIS_DOWN = "redis://127.0.0.1:9";

afterAll(async () => {
  await prisma.$disconnect();
});

async function until(what: string, check: () => Promise<boolean>) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting until ${what}`);
}

/** A job that tells the canvas's viewers, through Redis, about a change. */
async function queuePublish() {
  // Leftovers of other suites are not this worker's business.
  await prisma.outboxJob.updateMany({
    where: { status: "PENDING" },
    data: { nextRunAt: new Date(Date.now() + 86_400_000) },
  });
  const id = randomBytes(6).toString("hex");
  const event = await prisma.canvasEvent.create({
    data: {
      canvasId: `ccanvas${id}`,
      actorId: `cactor${id}`,
      entityId: `citem${id}`,
      entityVersion: 1,
      operation: "updated",
    },
  });
  return prisma.outboxJob.create({
    data: { type: "canvas.event.publish", payload: { eventId: event.id } },
  });
}

describe("the outbox worker after SIGTERM", () => {
  it.each([
    ["Redis up", REDIS_URL, "COMPLETED"],
    ["Redis down", REDIS_DOWN, "PENDING"],
  ])(
    "exits with %s",
    async (_name, redisUrl, status) => {
      const { id } = await queuePublish();
      const worker = spawn(
        process.execPath,
        ["--import", "tsx", "scripts/outbox-worker.ts"],
        { env: { ...process.env, REDIS_URL: redisUrl }, stdio: "ignore" },
      );
      const exit = once(worker, "exit");
      try {
        await until("the job was tried", async () => {
          const job = await prisma.outboxJob.findUniqueOrThrow({
            where: { id },
          });
          if (job.status === "PENDING" && job.lastError)
            // ioredis gave up on this command, not on its connection.
            expect(job.lastError).toMatch(/max retries per request/i);
          return job.attempts === 1 && job.status === status;
        });
        worker.kill("SIGTERM");
        const ended = await Promise.race([
          exit,
          new Promise((resolve) => setTimeout(() => resolve("hung"), 10_000)),
        ]);
        expect(ended).toEqual([0, null]);
      } finally {
        worker.kill("SIGKILL");
      }
    },
    60_000,
  );
});
