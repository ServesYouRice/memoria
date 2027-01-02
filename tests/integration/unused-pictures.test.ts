/** Deleted pictures give their storage back, and only when nothing shows them. */
import { randomBytes } from "crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  beforeLocks: null as null | (() => Promise<unknown>),
}));
vi.mock("@/lib/cache/redis-client", () => ({ getRedisClient: () => null }));
// The sweep's first lock: what happens between its two phases.
vi.mock("@/lib/uploads/lifecycle", async (importOriginal) => {
  const actual = await importOriginal<typeof Lifecycle>();
  return {
    ...actual,
    lockUploadQuotas: async (
      ...args: Parameters<typeof actual.lockUploadQuotas>
    ) => {
      const hook = state.beforeLocks;
      state.beforeLocks = null;
      await hook?.();
      return actual.lockUploadQuotas(...args);
    },
  };
});

import type { OutboxJob } from "@/generated/prisma/client";
import type * as Lifecycle from "@/lib/uploads/lifecycle";
import { prisma } from "@/lib/db";
import { createTrashRetentionHandler } from "@/lib/retention/outbox-handler";
import { chargeUploadQuota } from "@/lib/uploads/lifecycle";
import { releaseUnusedPictures } from "@/lib/uploads/unused-pictures";

afterAll(async () => {
  await prisma.$disconnect();
});

const longAgo = () => new Date(Date.now() - 40 * 86_400_000);
const box = { positionX: 0, positionY: 0, width: 200, height: 100 };

async function seed(upload: object = {}) {
  const user = await prisma.user.create({
    data: { email: `picture-${randomBytes(8).toString("hex")}@example.com` },
  });
  const canvas = await prisma.canvas.create({
    data: { name: "Pictures", userId: user.id },
  });
  await prisma.$transaction((tx) =>
    chargeUploadQuota(tx, {
      userId: user.id,
      size: 7,
      maxFiles: 500,
      maxBytes: 1000,
    }),
  );
  const asset = await prisma.uploadAsset.create({
    data: {
      userId: user.id,
      canvasId: canvas.id,
      storageKey: `k/${randomBytes(8).toString("hex")}`,
      storageMode: "local",
      filename: "a.png",
      mimeType: "image/png",
      size: 7,
      status: "ACTIVE",
      createdAt: longAgo(),
      ...upload,
    },
  });
  const content = { url: `/api/v1/uploads/${asset.id}`, filename: "a.png" };
  const card = (canvasId = canvas.id, extra: object = {}) => ({
    canvasId,
    type: "IMAGE" as const,
    ...box,
    content,
    createdById: user.id,
    ...extra,
  });
  const quota = () =>
    prisma.uploadQuota.findUniqueOrThrow({ where: { userId: user.id } });
  const status = async () =>
    (await prisma.uploadAsset.findUniqueOrThrow({ where: { id: asset.id } }))
      .status;
  return { user, canvas, asset, content, card, quota, status };
}
const version = (canvasId: string, snapshot: object = { items: [] }) =>
  prisma.canvasVersion.create({ data: { canvasId, name: "v", snapshot } });
const daily = () => ({
  uploadedBefore: new Date(Date.now() - 30 * 86_400_000),
  deadlineAt: Date.now() + 30_000,
});
/** Holds a saved version's row, as a slow read of it would, until released. */
async function holdVersion(id: string) {
  let release = () => {};
  const until = new Promise<void>((resolve) => (release = resolve));
  let held = () => {};
  const started = new Promise<void>((resolve) => (held = resolve));
  const done = prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 AS "x" FROM "CanvasVersion" WHERE "id" = ${id} FOR UPDATE`;
      held();
      await until;
    },
    { timeout: 60_000 },
  );
  await started;
  return async () => {
    release();
    await done;
  };
}
const sweep = () =>
  createTrashRetentionHandler(prisma)({
    id: `sweep-${randomBytes(4).toString("hex")}`,
    type: "retention.trash",
    payload: {},
  } as unknown as OutboxJob);

describe("a picture whose card is gone", () => {
  it("gives its storage back once, when the card leaves Trash for good", async () => {
    const { asset, card, quota, status } = await seed();
    await prisma.canvasItem.create({
      data: card(undefined, { deletedAt: longAgo() }),
    });
    await sweep();
    await sweep();
    expect(await status()).toBe("DELETING");
    expect(await quota()).toMatchObject({ assetCount: 0, totalBytes: 0n });
    expect(
      await prisma.outboxJob.count({
        where: { dedupeKey: `upload.delete:${asset.id}` },
      }),
    ).toBe(1);
  });

  it.each<[string, (s: Awaited<ReturnType<typeof seed>>) => Promise<unknown>]>([
    [
      "a card in Trash",
      ({ card }) =>
        prisma.canvasItem.create({
          data: card(undefined, { deletedAt: new Date() }),
        }),
    ],
    [
      "a card on someone else's canvas",
      async ({ card }) => {
        const other = await seed();
        await prisma.canvasItem.create({ data: card(other.canvas.id) });
      },
    ],
    [
      "a card on a template",
      async ({ user, card }) => {
        const template = await prisma.canvas.create({
          data: { name: "T", userId: user.id, isTemplate: true },
        });
        await prisma.canvasItem.create({ data: card(template.id) });
      },
    ],
    [
      "a saved version",
      ({ canvas, content }) =>
        prisma.canvasVersion.create({
          data: {
            canvasId: canvas.id,
            name: "before",
            snapshot: { items: [{ type: "IMAGE", content }] },
          },
        }),
    ],
    [
      "a note that links to it",
      ({ canvas, user, content }) =>
        prisma.canvasItem.create({
          data: {
            canvasId: canvas.id,
            type: "NOTE",
            ...box,
            content: { text: `From ${content.url}` },
            createdById: user.id,
          },
        }),
    ],
    [
      "a job that has yet to read it",
      ({ asset }) =>
        prisma.outboxJob.create({
          data: {
            type: "upload.copy",
            payload: { sourceAssetId: asset.id },
            nextRunAt: new Date(Date.now() + 86_400_000),
          },
        }),
    ],
  ])("is kept for %s", async (_name, use) => {
    const seeded = await seed();
    await use(seeded);
    await sweep();
    expect(await seeded.status()).toBe("ACTIVE");
    expect((await seeded.quota()).assetCount).toBe(1);
  });

  it("is released once the last saved version that showed it is gone", async () => {
    const { canvas, content, status } = await seed();
    const version = await prisma.canvasVersion.create({
      data: {
        canvasId: canvas.id,
        name: "before",
        snapshot: { items: [{ content }] },
      },
    });
    await sweep();
    expect(await status()).toBe("ACTIVE");
    await prisma.canvasVersion.delete({ where: { id: version.id } });
    await sweep();
    expect(await status()).toBe("DELETING");
  });

  it.each([
    ["was just uploaded and has no card yet", { createdAt: new Date() }],
    ["is a recording", { mimeType: "audio/webm" }],
  ])("is left alone when it %s", async (_name, upload) => {
    const { status } = await seed(upload);
    await sweep();
    expect(await status()).toBe("ACTIVE");
  });

  it("is kept when a card that uses it is being added at that moment", async () => {
    const { canvas, card, quota, status } = await seed();
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS "x" FROM "Canvas" WHERE "id" = ${canvas.id} FOR UPDATE`;
      await tx.canvasItem.create({ data: card() });
      // Not committed yet, so no other reader sees the card.
      await releaseUnusedPictures(prisma, {
        uploadedBefore: new Date(),
        deadlineAt: Date.now() + 4_000,
      });
    });
    expect(await status()).toBe("ACTIVE");
    expect((await quota()).assetCount).toBe(1);
  });
});

describe("the sweep of an account with a long history", () => {
  // Only the test's own pictures take up its steps, none of earlier tests.
  beforeEach(async () => {
    await prisma.uploadAsset.deleteMany();
  });

  it("reads each saved version once, and goes on where it ran out of time", async () => {
    const { canvas, content, status, user } = await seed();
    for (let n = 0; n < 12; n += 1) await version(canvas.id);
    const kept = await seed();
    await version(kept.canvas.id, { items: [{ content: kept.content }] });

    // Each run is stopped after a few steps, however fast the machine is.
    let read = 0;
    let runs = 0;
    while ((await status()) === "ACTIVE" && runs < 30) {
      runs += 1;
      let steps = 0;
      const signal = {
        get aborted() {
          return (steps += 1) > 6;
        },
      } as AbortSignal;
      const result = await releaseUnusedPictures(prisma, {
        ...daily(),
        signal,
      });
      read += result.snapshotsRead;
      // Progress asks for another run.
      expect(result.more || (await status()) !== "ACTIVE").toBe(true);
    }
    expect(await status()).toBe("DELETING");
    expect(runs).toBeGreaterThan(1);
    // Runs until nothing is left to read: 12 versions, and the other one.
    read += (await releaseUnusedPictures(prisma, daily())).snapshotsRead;
    expect(read).toBe(13);
    expect(await kept.status()).toBe("ACTIVE");

    // Another picture of the same person costs no second reading.
    const later = await prisma.uploadAsset.create({
      data: {
        userId: user.id,
        canvasId: canvas.id,
        storageKey: `k/${randomBytes(8).toString("hex")}`,
        storageMode: "local",
        filename: content.filename,
        mimeType: "image/png",
        size: 0,
        status: "ACTIVE",
        createdAt: longAgo(),
      },
    });
    const again = await releaseUnusedPictures(prisma, daily());
    expect(again).toEqual({ released: 1, snapshotsRead: 0, more: false });
    expect(
      (await prisma.uploadAsset.findUniqueOrThrow({ where: { id: later.id } }))
        .status,
    ).toBe("DELETING");
  });

  it("holds no canvas while it reads a saved version", async () => {
    const { canvas, status } = await seed();
    const release = await holdVersion((await version(canvas.id)).id);
    const sweeping = releaseUnusedPictures(prisma, daily());
    await expect
      .poll(
        () => prisma.$queryRaw`
          SELECT 1 AS "x" FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%UPDATE "CanvasVersion"%'`,
        { timeout: 3_000, interval: 20 },
      )
      .toHaveLength(1);
    // An edit at this moment gets the canvas at once.
    await prisma.$queryRaw`SELECT 1 AS "x" FROM "Canvas" WHERE "id" = ${canvas.id} FOR UPDATE NOWAIT`;
    await release();
    await sweeping;
    expect(await status()).toBe("DELETING");
  });

  it("puts off a version that cannot be read in time, and serves everyone else", async () => {
    const slow = await seed();
    const other = await seed();
    const release = await holdVersion((await version(slow.canvas.id)).id);
    try {
      await sweep();
      expect(await other.status()).toBe("DELETING");
      expect(await slow.status()).toBe("ACTIVE");
    } finally {
      await release();
    }
    await sweep();
    expect(await slow.status()).toBe("DELETING");
  });

  it.each<[string, (s: Awaited<ReturnType<typeof seed>>) => Promise<unknown>]>([
    ["a card", ({ card }) => prisma.canvasItem.create({ data: card() })],
    [
      "a saved version",
      ({ canvas, content }) => version(canvas.id, { items: [{ content }] }),
    ],
    [
      "a card on a canvas shared with its owner since",
      async ({ user, card }) => {
        const other = await seed();
        await prisma.canvasShare.create({
          data: {
            canvasId: other.canvas.id,
            email: user.email,
            recipientId: user.id,
            role: "EDIT",
          },
        });
        await prisma.canvasItem.create({ data: card(other.canvas.id) });
      },
    ],
  ])("sees %s added after it read everything", async (_name, add) => {
    const seeded = await seed();
    let added = false;
    state.beforeLocks = async () => {
      await add(seeded);
      added = true;
    };
    await releaseUnusedPictures(prisma, daily());
    expect(added).toBe(true);
    expect(await seeded.status()).toBe("ACTIVE");
  });
});
