/** Deleted pictures give their storage back, and only when nothing shows them. */
import { randomBytes } from "crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cache/redis-client", () => ({ getRedisClient: () => null }));

import type { OutboxJob } from "@/generated/prisma/client";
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
