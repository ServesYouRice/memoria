/** The page picture kept for a saved link goes where the link goes. */
import { randomBytes } from "crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cache/redis-client", () => ({ getRedisClient: () => null }));
vi.mock("@/lib/cache/canvas-cache", () => ({
  invalidateCanvasCache: vi.fn(async () => undefined),
}));

import { prisma } from "@/lib/db";
import { purgeCanvas } from "@/lib/canvas/purge-canvas";
import { revertChangeSet } from "@/lib/agents/service-core";
import {
  ASK_COMMAND_SUGGESTION_KIND,
  executeAskCommandSuggestion,
  getAskAssistantProfile,
} from "@/lib/ai/ask-commands";

afterAll(async () => {
  await prisma.$disconnect();
});

async function seed() {
  const user = await prisma.user.create({
    data: { email: `moved-${randomBytes(8).toString("hex")}@example.com` },
  });
  const [a, b] = [
    await prisma.canvas.create({ data: { name: "A", userId: user.id } }),
    await prisma.canvas.create({ data: { name: "B", userId: user.id } }),
  ];
  const item = await prisma.canvasItem.create({
    data: {
      canvasId: a.id,
      type: "BOOKMARK",
      positionX: 0,
      positionY: 0,
      width: 200,
      height: 100,
      content: { url: "https://a.example", title: "one" },
      createdById: user.id,
    },
  });
  const asset = await prisma.uploadAsset.create({
    data: {
      userId: user.id,
      canvasId: a.id,
      storageKey: `captures/${item.id}/page.jpg`,
      storageMode: "local",
      filename: "page.jpg",
      mimeType: "image/jpeg",
      size: 5,
      status: "ACTIVE",
      sourceItemId: item.id,
    },
  });
  const profile = await getAskAssistantProfile(user.id);
  const actor = { userId: user.id, agentProfileId: profile.id };
  const move = () =>
    executeAskCommandSuggestion({
      actor,
      agentProfile: profile,
      payload: {
        kind: ASK_COMMAND_SUGGESTION_KIND,
        command: { type: "move_items", boardId: b.id, itemIds: [item.id] },
      },
      summary: "Move",
    }) as Promise<{ changeSetId: string }>;
  const file = () => prisma.uploadAsset.findUnique({ where: { id: asset.id } });
  const purge = (id: string) =>
    prisma.$transaction((tx) => purgeCanvas(tx, id));
  return { a, b, item, actor, move, file, purge };
}

describe("files of a moved link", () => {
  it("outlive its old canvas", async () => {
    const { a, b, move, file, purge } = await seed();
    await move();
    expect((await file())?.canvasId).toBe(b.id);
    await purge(a.id);
    expect((await file())?.status).toBe("ACTIVE");
  });

  it("go back with it when the move is undone", async () => {
    const { a, b, actor, move, file, purge } = await seed();
    const { changeSetId } = await move();
    await revertChangeSet({ actor, changeSetId });
    expect((await file())?.canvasId).toBe(a.id);
    await purge(b.id);
    expect((await file())?.status).toBe("ACTIVE");
  });

  it("are kept when the link moved before its files moved with it", async () => {
    const { a, b, item, file, purge } = await seed();
    await prisma.canvasItem.update({
      where: { id: item.id },
      data: { canvasId: b.id },
    });
    await purge(a.id);
    expect(await file()).toMatchObject({ canvasId: b.id, status: "ACTIVE" });
  });

  it("go with the canvas the link is still on", async () => {
    const { a, file, purge } = await seed();
    await purge(a.id);
    expect(await file()).toBeNull();
  });
});
