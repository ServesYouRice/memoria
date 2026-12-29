/**
 * Deletions queued by an earlier version with 8 tries, or given up by it, are
 * taken up again when the worker starts, and never cost a file that is in use.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAccountExportDeleteHandler } from "@/lib/account-export/outbox-handler";
import { prisma } from "@/lib/db";
import {
  FILE_DELETION_ATTEMPTS,
  OPERATOR_CANCELLED,
  failingFileDeletionsWhere,
  resumeFileDeletions,
} from "@/lib/outbox/file-deletion";
import { createThumbnailDeleteHandler } from "@/lib/thumbnails/outbox-handler";
import { createUploadDeleteHandler } from "@/lib/uploads/outbox-handler";
import { writePrivateUploadObject } from "@/lib/uploads/private-storage";

let root: string;
const before = {
  UPLOAD_STORAGE: process.env.UPLOAD_STORAGE,
  UPLOAD_LOCAL_DIR: process.env.UPLOAD_LOCAL_DIR,
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "memoria-resume-"));
  process.env.UPLOAD_STORAGE = "local";
  process.env.UPLOAD_LOCAL_DIR = root;
});
afterEach(async () => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(root, { recursive: true, force: true });
});
afterAll(async () => {
  await prisma.$disconnect();
});

const unique = () => randomBytes(6).toString("hex");

const store = (storageKey: string) =>
  writePrivateUploadObject("local", storageKey, Buffer.from("file"), "x/y");
const stored = async (storageKey: string) =>
  (await readdir(root, { recursive: true })).some((path) =>
    path.endsWith(storageKey.split("/").at(-1)!),
  );

async function owner() {
  const user = await prisma.user.create({
    data: { email: `resume-${unique()}@example.com` },
  });
  const canvas = await prisma.canvas.create({
    data: { name: "Board", userId: user.id },
  });
  return { user, canvas };
}

const upload = (userId: string, canvasId: string, storageKey: string) =>
  prisma.uploadAsset.create({
    data: {
      userId,
      canvasId,
      storageKey,
      storageMode: "local",
      filename: "a.png",
      mimeType: "image/png",
      size: 4,
      status: "ACTIVE",
    },
  });

const uploadPayload = (storageKey: string) => ({
  assetId: `casset${unique()}`,
  userId: `cuser${unique()}`,
  storageMode: "local",
  storageKey,
  size: 4,
  quotaReleased: true,
});

const queued = (
  data: Partial<Parameters<typeof prisma.outboxJob.create>[0]["data"]>,
) =>
  prisma.outboxJob.create({
    data: {
      type: "upload.delete",
      payload: uploadPayload(`uploads/${unique()}.png`),
      maxAttempts: 8,
      ...data,
    } as never,
  });
const jobOf = (id: string) =>
  prisma.outboxJob.findUniqueOrThrow({ where: { id } });

describe("deletions an earlier version queued", () => {
  it("get today's patience once, and only where that is safe", async () => {
    await resumeFileDeletions(prisma);
    const later = new Date(Date.now() + 3_600_000);
    const dead = { status: "DEAD", attempts: 8, lastError: "S3 down" } as const;
    const givenUp = await Promise.all(
      [
        "upload.delete",
        "upload.direct.expire",
        "thumbnail.delete",
        "account-export.delete",
      ].map((type) => queued({ type, ...dead })),
    );
    const waiting = await queued({ attempts: 5, nextRunAt: later });
    const running = await queued({ status: "RUNNING", attempts: 8 });
    const cancelled = await queued({ ...dead, lastError: OPERATOR_CANCELLED });
    const other = await queued({ type: "email.verification", ...dead });
    const done = await queued({ status: "COMPLETED", attempts: 1 });

    // Two workers may start together.
    const counts = await Promise.all([
      resumeFileDeletions(prisma),
      resumeFileDeletions(prisma),
    ]);
    expect(counts[0] + counts[1]).toBe(5);

    for (const { id } of givenUp) {
      const job = await jobOf(id);
      expect(job).toMatchObject({
        status: "PENDING",
        attempts: 0,
        maxAttempts: FILE_DELETION_ATTEMPTS,
      });
      expect(job.nextRunAt.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
    }
    expect(await jobOf(waiting.id)).toMatchObject({
      status: "PENDING",
      attempts: 5,
      maxAttempts: FILE_DELETION_ATTEMPTS,
      nextRunAt: later,
    });
    for (const job of [running, cancelled, other, done]) {
      expect(await jobOf(job.id)).toEqual(job);
    }

    // One that gives up again stays a dead letter for a person.
    await prisma.outboxJob.update({
      where: { id: givenUp[0]!.id },
      data: { status: "DEAD", attempts: FILE_DELETION_ATTEMPTS },
    });
    expect(await resumeFileDeletions(prisma)).toBe(0);
    await prisma.outboxJob.deleteMany({
      where: {
        id: {
          in: [...givenUp, waiting, running, cancelled, other, done].map(
            ({ id }) => id,
          ),
        },
      },
    });
  });

  it("are finished by the real worker, but never on a file in use", async () => {
    await prisma.outboxJob.updateMany({
      where: { status: "PENDING" },
      data: { nextRunAt: new Date(Date.now() + 86_400_000) },
    });
    const { user, canvas } = await owner();
    const lost = `uploads/${unique()}.png`;
    const used = `uploads/${unique()}.png`;
    await Promise.all([lost, used].map(store));
    await upload(user.id, canvas.id, used);
    const jobs = await Promise.all(
      [lost, used].map((storageKey) =>
        queued({
          status: "DEAD",
          attempts: 8,
          payload: uploadPayload(storageKey),
        }),
      ),
    );
    const worker = spawn(
      process.execPath,
      ["--import", "tsx", "scripts/outbox-worker.ts"],
      {
        env: { ...process.env, REDIS_URL: "redis://127.0.0.1:9" },
        stdio: "ignore",
      },
    );
    const exit = once(worker, "exit");
    try {
      const deadline = Date.now() + 45_000;
      for (;;) {
        const rows = await Promise.all(jobs.map(({ id }) => jobOf(id)));
        if (rows.every(({ status }) => status === "COMPLETED")) break;
        if (Date.now() > deadline) throw new Error("The jobs did not finish");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(await stored(lost)).toBe(false);
      expect(await stored(used)).toBe(true);
    } finally {
      worker.kill("SIGTERM");
      await exit;
    }
  }, 60_000);
});

it("reports deletions that fail while many others wait, not a long queue", async () => {
  const failing = () =>
    prisma.outboxJob.count({ where: failingFileDeletionsWhere(new Date()) });
  const before = await failing();
  const nextRunAt = new Date(Date.now() - 3 * 60_000);
  // Healthy: waiting, on the first try, or failed and not overdue.
  const jobs = [
    await queued({ nextRunAt }),
    await queued({ nextRunAt, status: "RUNNING", attempts: 1 }),
    await queued({ attempts: 1 }),
  ];
  expect(await failing()).toBe(before);
  jobs.push(
    await queued({ nextRunAt, attempts: 1 }),
    await queued({ nextRunAt, status: "RUNNING", attempts: 2 }),
    await queued({ attempts: 8, nextRunAt: new Date(Date.now() + 60_000) }),
  );
  expect(await failing()).toBe(before + 3);
  await prisma.outboxJob.deleteMany({
    where: { id: { in: jobs.map(({ id }) => id) } },
  });
});

describe("a late deletion of a file that is in use again", () => {
  it("leaves an upload that is active", async () => {
    const { user, canvas } = await owner();
    const storageKey = `uploads/${unique()}.png`;
    await store(storageKey);
    const asset = await upload(user.id, canvas.id, storageKey);
    const run = async () =>
      createUploadDeleteHandler(prisma)(
        await queued({ payload: uploadPayload(storageKey) }),
      );
    await run();
    expect(await stored(storageKey)).toBe(true);
    await prisma.uploadAsset.update({
      where: { id: asset.id },
      data: { status: "DELETING" },
    });
    await run();
    expect(await stored(storageKey)).toBe(false);
  });

  it("leaves a preview that a canvas shows", async () => {
    const { canvas } = await owner();
    const storageKey = `thumbnails/${canvas.id}/5.png`;
    await store(storageKey);
    const run = async () =>
      createThumbnailDeleteHandler(prisma)(
        await queued({ type: "thumbnail.delete", payload: { storageKey } }),
      );
    // Installed.
    await prisma.canvas.update({
      where: { id: canvas.id },
      data: { thumbnailKey: storageKey },
    });
    await run();
    expect(await stored(storageKey)).toBe(true);
    // Replaced or removed.
    await prisma.canvas.update({
      where: { id: canvas.id },
      data: { thumbnailKey: null },
    });
    await run();
    expect(await stored(storageKey)).toBe(false);
  });

  it("leaves the archive of a finished export to the export's own job", async () => {
    const { user } = await owner();
    const storageKey = `account-exports/${user.id}/${unique()}.jsonl.gz`;
    await store(storageKey);
    const accountExport = await prisma.accountExport.create({
      data: {
        userId: user.id,
        status: "COMPLETED",
        formatVersion: 2,
        storageMode: "local",
        storageKey,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    const run = async (payload: object) =>
      createAccountExportDeleteHandler(prisma)(
        await queued({
          type: "account-export.delete",
          payload: { storageMode: "local", storageKey, ...payload },
        }),
      );
    await run({});
    expect(await stored(storageKey)).toBe(true);
    await run({ exportId: accountExport.id });
    expect(await stored(storageKey)).toBe(false);
  });
});
