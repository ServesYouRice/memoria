import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";

const { writeObject, deleteObject } = vi.hoisted(() => ({
  writeObject: vi.fn(),
  deleteObject: vi.fn(),
}));

vi.mock("@/lib/uploads/private-storage", () => ({
  writePrivateUploadObject: writeObject,
  deletePrivateUploadObject: deleteObject,
}));

import { createThumbnailStoreHandler } from "@/lib/thumbnails/outbox-handler";

function fakePrisma(currentRevision: bigint, oldKey: string | null = null) {
  const candidate = {
    id: "clzzzzzzzzzzzzzzzzzzzzzzz",
    canvasId: "clxxxxxxxxxxxxxxxxxxxxxxx",
    revision: 4n,
    mimeType: "image/png",
    bytes: Buffer.from("png"),
    createdAt: new Date(),
  };
  const candidateDelete = vi.fn().mockResolvedValue({ count: 1 });
  const enqueued = vi.fn();
  const canvasUpdate = vi.fn().mockResolvedValue({ count: 1 });
  const client = {
    canvasThumbnailCandidate: {
      findUnique: vi.fn().mockResolvedValue(candidate),
      findMany: vi.fn().mockResolvedValue([candidate]),
      deleteMany: candidateDelete,
    },
    outboxJob: { createMany: enqueued },
    canvas: {
      findUnique: vi.fn().mockResolvedValue({ thumbnailKey: oldKey }),
      updateMany: canvasUpdate,
    },
    $queryRaw: vi.fn().mockResolvedValue([{ revision: currentRevision }]),
    $transaction: vi.fn(async (callback: (tx: unknown) => unknown) =>
      callback(client),
    ),
  };
  return {
    client: client as unknown as PrismaClient,
    candidateDelete,
    canvasUpdate,
    enqueued,
  };
}

describe("thumbnail outbox handler", () => {
  beforeEach(() => vi.clearAllMocks());

  it("stores the candidate with a truthful extension and MIME type", async () => {
    const { client, canvasUpdate } = fakePrisma(4n);
    await createThumbnailStoreHandler(client)({
      payload: { candidateId: "clzzzzzzzzzzzzzzzzzzzzzzz" },
    } as never);
    expect(writeObject).toHaveBeenCalledWith(
      expect.any(String),
      "thumbnails/clxxxxxxxxxxxxxxxxxxxxxxx/4-clzzzzzzzzzzzzzzzzzzzzzzz.png",
      Buffer.from("png"),
      "image/png",
      undefined,
    );
    expect(canvasUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          thumbnailKey:
            "thumbnails/clxxxxxxxxxxxxxxxxxxxxxxx/4-clzzzzzzzzzzzzzzzzzzzzzzz.png",
          thumbnailRevision: 4n,
        }),
      }),
    );
  });

  it("installs a first preview even at revision 0", async () => {
    const { client, canvasUpdate } = fakePrisma(4n);
    await createThumbnailStoreHandler(client)({
      payload: { candidateId: "clzzzzzzzzzzzzzzzzzzzzzzz" },
    } as never);
    expect(canvasUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([{ thumbnailKey: null }]),
        }),
      }),
    );
  });

  it("drops a stale candidate, with what a stopped worker may have stored", async () => {
    const { client, candidateDelete, enqueued } = fakePrisma(5n);
    await createThumbnailStoreHandler(client)({
      payload: { candidateId: "clzzzzzzzzzzzzzzzzzzzzzzz" },
    } as never);
    expect(candidateDelete).toHaveBeenCalled();
    expect(enqueued.mock.calls[0]![0].data).toEqual([
      expect.objectContaining({
        type: "thumbnail.delete",
        payload: {
          storageKey:
            "thumbnails/clxxxxxxxxxxxxxxxxxxxxxxx/4-clzzzzzzzzzzzzzzzzzzzzzzz.png",
        },
      }),
    ]);
    expect(writeObject).not.toHaveBeenCalled();
  });
});
