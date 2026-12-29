/**
 * The outbox worker must end by itself after SIGTERM, also once a job has
 * opened its Redis connection. Needs TEST_DATABASE_URL and a Redis at
 * TEST_REDIS_URL (default redis://127.0.0.1:6379).
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import {
  connect,
  createServer as createTcpServer,
  type AddressInfo,
  type Socket,
} from "node:net";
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

/** Leftovers of other suites are not this worker's business. */
async function postponeOthers() {
  await prisma.outboxJob.updateMany({
    where: { status: "PENDING" },
    data: { nextRunAt: new Date(Date.now() + 86_400_000) },
  });
}

/** A job that tells the canvas's viewers, through Redis, about a change. */
async function queuePublish() {
  await postponeOthers();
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

/** Redis behind a door that the test can shut. */
async function redisThatGoes() {
  const target = new URL(REDIS_URL);
  const sockets = new Set<Socket>();
  const door = createTcpServer((client) => {
    const redis = connect(Number(target.port || 6379), target.hostname);
    for (const [from, to] of [
      [client, redis],
      [redis, client],
    ] as const) {
      sockets.add(from);
      from.on("error", () => to.destroy());
      from.on("close", () => to.destroy());
      from.pipe(to);
    }
  });
  door.listen(0, "127.0.0.1");
  await once(door, "listening");
  const url = new URL(REDIS_URL);
  url.host = `127.0.0.1:${(door.address() as AddressInfo).port}`;
  return {
    url: url.href,
    used: () => sockets.size > 0,
    go: () => {
      door.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

describe("the outbox worker after SIGTERM", () => {
  it("exits when Redis went away after it was used", async () => {
    const { id } = await queuePublish();
    const redis = await redisThatGoes();
    const worker = spawn(
      process.execPath,
      ["--import", "tsx", "scripts/outbox-worker.ts"],
      { env: { ...process.env, REDIS_URL: redis.url }, stdio: "ignore" },
    );
    const exit = once(worker, "exit");
    try {
      await until("the job was done", async () => {
        const job = await prisma.outboxJob.findUniqueOrThrow({ where: { id } });
        return job.status === "COMPLETED";
      });
      expect(redis.used()).toBe(true);
      redis.go();
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      worker.kill("SIGTERM");
      const ended = await Promise.race([
        exit,
        new Promise((resolve) => setTimeout(() => resolve("hung"), 5_000)),
      ]);
      expect(ended).toEqual([0, null]);
    } finally {
      worker.kill("SIGKILL");
      redis.go();
    }
  }, 60_000);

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
          new Promise((resolve) => setTimeout(() => resolve("hung"), 5_000)),
        ]);
        expect(ended).toEqual([0, null]);
      } finally {
        worker.kill("SIGKILL");
      }
    },
    60_000,
  );

  // Storage that takes the delete and answers only when the test says so.
  it.each([
    ["finishes a job that ends in time", true, "COMPLETED", 1],
    ["hands back a job that does not", false, "PENDING", 0],
  ])(
    "%s",
    async (_name, answers, status, attempts) => {
      await postponeOthers();
      const waiting: ServerResponse[] = [];
      const storage = createServer((_request, response) => {
        waiting.push(response);
      });
      storage.listen(0, "127.0.0.1");
      await once(storage, "listening");
      const { id } = await prisma.outboxJob.create({
        data: {
          type: "account-export.delete",
          payload: {
            storageMode: "s3",
            storageKey: `account-exports/${randomBytes(6).toString("hex")}`,
          },
        },
      });
      const worker = spawn(
        process.execPath,
        ["--import", "tsx", "scripts/outbox-worker.ts"],
        {
          env: {
            ...process.env,
            REDIS_URL: REDIS_DOWN,
            UPLOAD_STORAGE: "s3",
            S3_ENDPOINT: `http://127.0.0.1:${(storage.address() as AddressInfo).port}`,
            S3_BUCKET: "test",
            S3_REGION: "us-east-1",
            S3_ACCESS_KEY_ID: "test",
            S3_SECRET_ACCESS_KEY: "test-secret",
            OUTBOX_HANDLER_TIMEOUT_MS: "60000",
            OUTBOX_LEASE_MS: "90000",
          },
          stdio: "ignore",
        },
      );
      const exit = once(worker, "exit");
      try {
        await until("storage was asked", async () => waiting.length > 0);
        worker.kill("SIGTERM");
        if (answers) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          for (const response of waiting) response.writeHead(204).end();
        }
        const ended = await Promise.race([
          exit,
          new Promise((resolve) => setTimeout(() => resolve("hung"), 12_000)),
        ]);
        expect(ended).toEqual([0, null]);
        expect(
          await prisma.outboxJob.findUniqueOrThrow({
            where: { id },
            select: { status: true, attempts: true, leaseOwner: true },
          }),
        ).toEqual({ status, attempts, leaseOwner: null });
      } finally {
        worker.kill("SIGKILL");
        storage.closeAllConnections();
        storage.close();
      }
    },
    60_000,
  );
});
