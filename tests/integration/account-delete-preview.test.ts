/**
 * A preview is installed while its owner deletes the account: the deletion
 * succeeds and no preview file stays behind.
 */
import { randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type * as Lifecycle from "@/lib/uploads/lifecycle";
import type * as Thumbnails from "@/lib/thumbnails/outbox-handler";

const auth = vi.hoisted(() => ({ userId: "", email: "" }));
/** Runs once, inside the account's transaction, at the named step. */
const at = vi.hoisted(
  () => ({}) as Record<"preview" | "upload", undefined | (() => Promise<void>)>,
);
vi.mock("@/lib/api/auth", () => ({ requireAuth: async () => ({ ...auth }) }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@/lib/auth/credentials", () => ({
  getCredentialPasswordHash: vi.fn(async () => "stored-hash"),
}));
vi.mock("@/lib/auth/password", () => ({
  verifyPassword: vi.fn(async () => true),
}));
vi.mock("@/lib/uploads/private-storage", () => ({
  deletePrivateUploadObject: vi.fn(async () => undefined),
  writePrivateUploadObject: vi.fn(async () => undefined),
}));
vi.mock("@/lib/thumbnails/outbox-handler", async (original) => {
  const real = await original<typeof Thumbnails>();
  return {
    ...real,
    enqueueThumbnailDeletion: async (
      ...args: Parameters<typeof real.enqueueThumbnailDeletion>
    ) => {
      const step = at.preview;
      at.preview = undefined;
      await step?.();
      return real.enqueueThumbnailDeletion(...args);
    },
  };
});
vi.mock("@/lib/uploads/lifecycle", async (original) => {
  const real = await original<typeof Lifecycle>();
  return {
    ...real,
    enqueueUploadDeletion: async (
      ...args: Parameters<typeof real.enqueueUploadDeletion>
    ) => {
      const step = at.upload;
      at.upload = undefined;
      await step?.();
      return real.enqueueUploadDeletion(...args);
    },
  };
});

import { DELETE } from "@/app/api/v1/users/account/route";
import { prisma } from "@/lib/db";
import { createThumbnailStoreHandler } from "@/lib/thumbnails/outbox-handler";

beforeEach(() => {
  at.preview = undefined;
  at.upload = undefined;
});
afterAll(() => prisma.$disconnect());

it.each([
  ["after its canvases are read", "preview"],
  ["after its waiting previews are dropped", "upload"],
] as const)(
  "leaves no preview installed %s",
  async (_name, step) => {
    const tag = randomBytes(6).toString("hex");
    const user = await prisma.user.create({
      data: { email: `account-preview-${tag}@example.com` },
    });
    Object.assign(auth, { userId: user.id, email: user.email });
    const canvas = await prisma.canvas.create({
      data: { name: "Board", userId: user.id },
    });
    const oldKey = `thumbnails/${canvas.id}/0.png`;
    await prisma.canvas.update({
      where: { id: canvas.id },
      data: { thumbnailKey: oldKey, thumbnailRevision: 0n },
    });
    await prisma.uploadQuota.create({
      data: { userId: user.id, assetCount: 1, totalBytes: 4n },
    });
    await prisma.uploadAsset.create({
      data: {
        userId: user.id,
        canvasId: canvas.id,
        storageKey: `uploads/${tag}.png`,
        storageMode: "local",
        filename: "a.png",
        mimeType: "image/png",
        size: 4,
        status: "ACTIVE",
      },
    });
    const event = await prisma.canvasEvent.create({
      data: {
        canvasId: canvas.id,
        actorId: user.id,
        entityId: canvas.id,
        entityVersion: 1,
        operation: "canvas.update",
      },
    });
    const candidate = await prisma.canvasThumbnailCandidate.create({
      data: {
        canvasId: canvas.id,
        revision: event.sequence,
        mimeType: "image/png",
        bytes: Buffer.from("x"),
      },
    });
    let stored: Promise<void> | undefined;
    at[step] = async () => {
      stored = createThumbnailStoreHandler(prisma)({
        payload: { candidateId: candidate.id },
      } as never);
      // Reported below; until then it may wait for the account's locks.
      stored.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
    };

    const response = await DELETE(
      new NextRequest("http://localhost/api/v1/users/account", {
        method: "DELETE",
        body: JSON.stringify({ password: "pw", confirmation: "DELETE" }),
      }),
    );
    expect(stored).toBeDefined();
    await expect(stored).resolves.toBeUndefined();
    expect(response.status).toBe(200);
    const jobs = await prisma.outboxJob.findMany({
      where: { type: "thumbnail.delete", dedupeKey: { contains: canvas.id } },
    });
    expect(
      jobs.map(({ payload }) => (payload as { storageKey: string }).storageKey),
    ).toEqual(
      expect.arrayContaining([
        oldKey,
        `thumbnails/${canvas.id}/${event.sequence}-${candidate.id}.png`,
      ]),
    );
  },
  30_000,
);
