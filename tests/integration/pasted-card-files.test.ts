/**
 * A picture or PDF card pasted onto another canvas gets its own copy of the
 * file there, so it opens for everyone who can see that canvas.
 */
import { randomBytes } from "crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { OutboxJob } from "@/generated/prisma/client";

const session = vi.hoisted(() => ({
  user: null as null | { id: string; email: string },
}));
vi.mock("@/lib/cache/redis-client", () => ({ getRedisClient: () => null }));
vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => (session.user ? session : null)),
}));
vi.mock("@/lib/uploads/private-storage", () => ({
  readPrivateUploadObject: vi.fn(async () => ({
    body: new Response("x").body,
    etag: '"1"',
    contentLength: 1,
  })),
  writePrivateUploadObject: vi.fn(async () => undefined),
}));

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { POST as createItem } from "@/app/api/v1/canvas-items/route";
import { GET as readUpload } from "@/app/api/v1/uploads/[assetId]/route";
import { createUploadCopyHandler } from "@/lib/uploads/copy-upload";
import { LAUNCH_LIMITS } from "@/lib/policy/launch-limits";

afterAll(async () => {
  await prisma.$disconnect();
});

const hex = () => randomBytes(8).toString("hex");

async function seed() {
  const email = `paste-${hex()}@example.com`;
  const { id: userId } = await prisma.user.create({ data: { email } });
  const canvas = () =>
    prisma.canvas.create({
      data: { name: "P", userId, isPublic: true, shareToken: hex() },
    });
  const from = await canvas();
  const upload = (mimeType: string) =>
    prisma.uploadAsset.create({
      data: {
        userId,
        canvasId: from.id,
        storageKey: `uploads/${hex()}`,
        storageMode: "local",
        filename: "a",
        mimeType,
        size: 7,
        status: "ACTIVE",
      },
    });
  return { user: { id: userId, email }, from, to: await canvas(), upload };
}

const paste = (canvasId: string, type: string, content: object) =>
  createItem(
    new NextRequest("http://localhost/api/v1/canvas-items", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        canvasId,
        type,
        positionX: 0,
        positionY: 0,
        width: 200,
        height: 120,
        content,
      }),
    }),
  );
const open = (assetId: string, share: string) =>
  readUpload(
    new NextRequest(
      `http://localhost/api/v1/uploads/${assetId}?share=${share}`,
    ),
    { params: Promise.resolve({ assetId }) },
  );
const cards = {
  IMAGE: {
    mimeType: "image/png",
    content: (id: string) => ({
      url: `/api/v1/uploads/${id}`,
      filename: "a.png",
    }),
    idOf: (content: { url?: string }) => content.url!.split("/").pop()!,
  },
  PDF: {
    mimeType: "application/pdf",
    content: (id: string) => ({
      assetId: id,
      filename: "a.pdf",
      size: 7,
      textStatus: "ready",
    }),
    idOf: (content: { assetId?: string }) => content.assetId!,
  },
} as const;

describe("a card pasted from another canvas", () => {
  it.each(["IMAGE", "PDF"] as const)(
    "%s: opens through the public link of the canvas it was pasted to",
    async (type) => {
      const { user, from, to, upload } = await seed();
      const source = await upload(cards[type].mimeType);
      session.user = user;
      const response = await paste(to.id, type, cards[type].content(source.id));
      expect(response.status).toBe(201);
      const { content } = (await response.json()) as { content: object };
      const copyId = cards[type].idOf(content);
      expect(copyId).not.toBe(source.id);
      expect(
        await prisma.uploadAsset.findUniqueOrThrow({ where: { id: copyId } }),
      ).toMatchObject({ canvasId: to.id, userId: user.id, status: "PENDING" });
      expect(
        await prisma.uploadQuota.findUnique({ where: { userId: user.id } }),
      ).toMatchObject({ assetCount: 1, totalBytes: 7n });

      const job = await prisma.outboxJob.findUniqueOrThrow({
        where: { dedupeKey: `upload.copy:${copyId}` },
      });
      await createUploadCopyHandler(prisma)(job as OutboxJob);

      session.user = null;
      expect((await open(copyId, to.shareToken!)).status).toBe(200);
      // The original still opens through its own canvas only.
      expect((await open(source.id, to.shareToken!)).status).toBe(401);
      expect((await open(source.id, from.shareToken!)).status).toBe(200);
    },
  );

  it("keeps its file on the same canvas, and copies nothing its maker may not open", async () => {
    const owner = await seed();
    const stranger = await seed();
    const source = await owner.upload("image/png");
    const content = cards.IMAGE.content(source.id);
    for (const [user, canvasId] of [
      [owner.user, owner.from.id],
      [stranger.user, stranger.to.id],
    ] as const) {
      session.user = user;
      const response = await paste(canvasId, "IMAGE", content);
      expect(response.status).toBe(201);
      expect((await response.json()).content).toEqual(content);
    }
    expect(
      await prisma.uploadAsset.count({
        where: { canvas: { userId: stranger.user.id } },
      }),
    ).toBe(0);
  });

  it("is refused when the storage is full, like any upload", async () => {
    const { user, to, upload } = await seed();
    const source = await upload("image/png");
    await prisma.uploadQuota.create({
      data: {
        userId: user.id,
        assetCount: LAUNCH_LIMITS.uploadsPerUser,
        totalBytes: 7n,
      },
    });
    session.user = user;
    const response = await paste(
      to.id,
      "IMAGE",
      cards.IMAGE.content(source.id),
    );
    expect(response.status).toBe(400);
    expect(await prisma.canvasItem.count({ where: { canvasId: to.id } })).toBe(
      0,
    );
  });

  it("waits for an account deletion that holds the quota and then takes the file", async () => {
    const { user, to, upload } = await seed();
    const source = await upload("image/png");
    await prisma.uploadQuota.create({
      data: { userId: user.id, assetCount: 1, totalBytes: 7n },
    });
    session.user = user;
    let pasting: Promise<Response> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "UploadQuota" WHERE "userId" = ${user.id} FOR UPDATE`;
        pasting = paste(to.id, "IMAGE", cards.IMAGE.content(source.id));
        await new Promise((resolve) => setTimeout(resolve, 700));
        await tx.$queryRaw`SELECT 1 FROM "UploadAsset" WHERE "id" = ${source.id} FOR UPDATE`;
      },
      { timeout: 10_000 },
    );
    expect((await pasting!).status).toBe(201);
  });
});
