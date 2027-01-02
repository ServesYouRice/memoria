/**
 * Background reading of a card waits while the card is in Trash. A job that
 * ended there would hold its key, and a restored card would never be read.
 */
import { randomBytes } from "crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

const stored = vi.hoisted(() => ({ beforeRead: async () => {} }));
vi.mock("@/lib/cache/canvas-cache", () => ({
  invalidateCanvasCache: vi.fn(async () => undefined),
}));
vi.mock("@/lib/uploads/private-storage", () => ({
  readPrivateUploadObject: vi.fn(async () => {
    await stored.beforeRead();
    return { body: new Response("x").body, etag: '"1"', contentLength: 1 };
  }),
}));

import type { OutboxJob } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { OutboxDeferError, type OutboxHandler } from "@/lib/outbox/types";
import { createPdfReadHandler } from "@/lib/pdf/outbox-handler";
import {
  createLinkEnrichmentHandler,
  enqueueLinkEnrichment,
} from "@/lib/services/link-enrichment";
import { createPageCopyHandler } from "@/lib/services/page-copy";
import { createVideoTranscriptHandler } from "@/lib/video/video-items";

afterAll(async () => {
  await prisma.$disconnect();
});

const MINUTE = 60_000;

async function card(
  type: "PDF" | "BOOKMARK",
  content: object,
  deletedAt: Date | null,
) {
  const user = await prisma.user.create({
    data: {
      email: `waits-${randomBytes(8).toString("hex")}@example.com`,
      autoEnrichLinks: true,
    },
  });
  const canvas = await prisma.canvas.create({
    data: { name: "Reading", userId: user.id },
  });
  const asset = await prisma.uploadAsset.create({
    data: {
      userId: user.id,
      canvasId: canvas.id,
      storageKey: `k/${randomBytes(8).toString("hex")}`,
      storageMode: "local",
      filename: "a.pdf",
      mimeType: "application/pdf",
      size: 1,
      status: "ACTIVE",
    },
  });
  const item = await prisma.canvasItem.create({
    data: {
      canvasId: canvas.id,
      type,
      positionX: 0,
      positionY: 0,
      width: 200,
      height: 100,
      content:
        type === "PDF"
          ? { assetId: asset.id, filename: "a.pdf", size: 1, ...content }
          : content,
      createdById: user.id,
      deletedAt,
    },
  });
  return { user, item };
}

const run = (handler: OutboxHandler, itemId: string) =>
  handler({
    payload: { itemId },
    attempts: 1,
    maxAttempts: 4,
  } as unknown as OutboxJob);
const moveTo = (itemId: string, deletedAt: Date | null) =>
  prisma.canvasItem.update({ where: { id: itemId }, data: { deletedAt } });

/** Runs the job and says how long it asked to wait. */
async function waitOf(handler: OutboxHandler, itemId: string) {
  const error = await run(handler, itemId).then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(OutboxDeferError);
  return (error as OutboxDeferError).retryAt.getTime() - Date.now();
}

const readPdf = () =>
  vi.fn(async () => ({
    status: "text" as const,
    text: "words only in the file",
    pageCount: 1,
    truncated: false,
  }));

describe("jobs for a card in Trash", () => {
  it("reads a PDF once it is back, and waits about as long as it was away", async () => {
    const { item } = await card("PDF", {}, new Date());
    const read = readPdf();
    const handler = createPdfReadHandler(prisma, { read });
    expect(await waitOf(handler, item.id)).toBeLessThanOrEqual(MINUTE);
    await moveTo(item.id, new Date(Date.now() - 10 * MINUTE));
    const tenth = await waitOf(handler, item.id);
    expect(tenth).toBeGreaterThan(9 * MINUTE);
    expect(tenth).toBeLessThan(11 * MINUTE);
    await moveTo(item.id, new Date(Date.now() - 24 * 60 * MINUTE));
    expect(await waitOf(handler, item.id)).toBeLessThanOrEqual(60 * MINUTE);
    expect(read).not.toHaveBeenCalled();

    await moveTo(item.id, null);
    await run(handler, item.id);
    await run(handler, item.id);
    expect(read).toHaveBeenCalledOnce();
    expect(
      await prisma.itemPageCopy.findUniqueOrThrow({
        where: { itemId: item.id },
      }),
    ).toMatchObject({ text: "words only in the file" });
  });

  it("waits too when the PDF is deleted while it is being read", async () => {
    const { item } = await card("PDF", {}, null);
    stored.beforeRead = async () => {
      await moveTo(item.id, new Date());
    };
    const handler = createPdfReadHandler(prisma, { read: readPdf() });
    await waitOf(handler, item.id);
    stored.beforeRead = async () => {};
    expect(
      await prisma.itemPageCopy.count({ where: { itemId: item.id } }),
    ).toBe(0);
  });

  it("keeps a link waiting for its details instead of skipping it", async () => {
    const { user, item } = await card(
      "BOOKMARK",
      { url: "https://example.com/a" },
      new Date(),
    );
    await enqueueLinkEnrichment(prisma, user.id, [{ itemId: item.id }]);
    const fetchPage = vi.fn(async () => ({
      ok: true as const,
      html: "<main>Words</main>",
      metadata: { title: "Page title" },
    }));
    const handler = createLinkEnrichmentHandler(prisma, {
      fetchPage: fetchPage as never,
    });
    await waitOf(handler, item.id);
    expect(fetchPage).not.toHaveBeenCalled();
    await moveTo(item.id, null);
    await run(handler, item.id);
    const after = await prisma.canvasItem.findUniqueOrThrow({
      where: { id: item.id },
    });
    // The page gave this title, so a later refresh may follow the page.
    expect(after.content).toMatchObject({
      title: "Page title",
      fetched: { title: "Page title" },
    });
  });

  it("does the same for saved page text and video captions", async () => {
    const { item } = await card(
      "BOOKMARK",
      { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
      new Date(),
    );
    await waitOf(createPageCopyHandler(prisma), item.id);
    vi.stubEnv("VIDEO_TRANSCRIPT_FETCH", "true");
    await waitOf(createVideoTranscriptHandler(prisma), item.id);
    vi.unstubAllEnvs();
  });
});
