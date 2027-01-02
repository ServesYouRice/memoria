/**
 * The scheduled refresh updates only what the page itself wrote on a card: a
 * title, description or picture the person chose stays.
 */
import { randomBytes } from "crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import type * as Ssrf from "@/lib/utils/ssrf-protection";

const state = vi.hoisted(() => ({ html: "" }));
vi.mock("@/lib/cache/canvas-cache", () => ({
  invalidateCanvasCache: vi.fn(async () => undefined),
}));
vi.mock("@/lib/utils/ssrf-protection", async (importOriginal) => ({
  ...(await importOriginal<typeof Ssrf>()),
  safeFetch: vi.fn(async () => ({ ok: true, status: 200, data: state.html })),
}));

import type { OutboxJob } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { createBookmarkRefreshHandler } from "@/lib/bookmarks/outbox-handler";

afterAll(async () => {
  await prisma.$disconnect();
});

const URL = "https://example.com/menu";

async function bookmark(content: object) {
  const user = await prisma.user.create({
    data: { email: `refresh-${randomBytes(8).toString("hex")}@example.com` },
  });
  const canvas = await prisma.canvas.create({
    data: { name: "Links", userId: user.id },
  });
  return prisma.canvasItem.create({
    data: {
      canvasId: canvas.id,
      type: "BOOKMARK",
      positionX: 0,
      positionY: 0,
      width: 200,
      height: 100,
      content: { url: URL, ...content },
      createdById: user.id,
    },
  });
}

async function refresh(itemId: string, title: string, description: string) {
  state.html = `<html><head><title>${title}</title><meta name="description" content="${description}"></head></html>`;
  await createBookmarkRefreshHandler(prisma)({
    payload: { itemId },
  } as unknown as OutboxJob);
  const item = await prisma.canvasItem.findUniqueOrThrow({
    where: { id: itemId },
  });
  return { item, content: item.content as Record<string, unknown> };
}

describe("bookmark refresh", () => {
  it("keeps a title the person wrote and fills only what is empty", async () => {
    const card = await bookmark({ title: "Anna's birthday dinner" });
    const first = await refresh(card.id, "Menu | Example", "Our dishes");
    expect(first.content).toMatchObject({
      title: "Anna's birthday dinner",
      description: "Our dishes",
    });

    // The filled field follows the page; the person's title still does not.
    const second = await refresh(card.id, "New menu", "Spring dishes");
    expect(second.content).toMatchObject({
      title: "Anna's birthday dinner",
      description: "Spring dishes",
    });

    // Once the person rewrites the description, it stays as well.
    await prisma.canvasItem.update({
      where: { id: card.id },
      data: { content: { ...second.content, description: "Table for six" } },
    });
    const third = await refresh(card.id, "Newer menu", "Summer dishes");
    expect(third.content).toMatchObject({
      title: "Anna's birthday dinner",
      description: "Table for six",
    });
    expect(third.item.version).toBe(second.item.version);
  });

  it("keeps following the page for a title it wrote itself", async () => {
    const card = await bookmark({ title: URL });
    await refresh(card.id, "Menu", "Dishes");
    const { content } = await refresh(card.id, "Menu 2", "Dishes");
    expect(content.title).toBe("Menu 2");
  });
});
