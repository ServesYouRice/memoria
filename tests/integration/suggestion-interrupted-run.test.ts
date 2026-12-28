/**
 * A suggestion whose run was cut off must not stay EXECUTING for ever, and a
 * second run must never repeat a write that did commit.
 */
import { randomBytes } from "crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cache/canvas-cache", () => ({
  invalidateCanvasCache: vi.fn(async () => undefined),
}));
vi.mock("@/lib/cache/redis-client", () => ({ getRedisClient: () => null }));

import { prisma } from "@/lib/db";
import { listScopedActionTimeline } from "@/lib/agents/query-core";
import {
  approveSuggestion,
  claimSuggestionForExecution,
  createCanvasItemWrite,
  normalizeAgentItemWriteData,
  rejectSuggestion,
} from "@/lib/agents/service-core";
import { applyCanvasPiles } from "@/lib/agents/piles";
import { archiveItems } from "@/lib/services/archive";
import { SUGGESTION_CLAIM_STALE_MS } from "@/lib/agents/suggestion-claim";

afterAll(async () => {
  await prisma.$disconnect();
});

const item = normalizeAgentItemWriteData({
  type: "NOTE",
  positionX: 0,
  positionY: 0,
  width: 200,
  height: 200,
  zIndex: 0,
  content: { text: "hi" },
});

async function setup() {
  const user = await prisma.user.create({
    data: { email: `claim-${randomBytes(6).toString("hex")}@example.com` },
  });
  const canvas = await prisma.canvas.create({
    data: { name: "Board", userId: user.id },
  });
  const profile = await prisma.agentProfile.create({
    data: { userId: user.id, name: "Agent", allowedCanvasIds: [canvas.id] },
  });
  const suggestion = await prisma.suggestion.create({
    data: {
      userId: user.id,
      agentProfileId: profile.id,
      kind: "INTERNAL_ORGANIZATION",
      status: "APPROVED",
      summary: "Add a note",
      payload: { kind: "canvas-item-create", canvasId: canvas.id },
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  const ids = { userId: user.id, suggestionId: suggestion.id };
  const actor = {
    userId: user.id,
    agentProfileId: profile.id,
    claimedSuggestionId: suggestion.id,
  };
  return { ids, actor, canvas, profile };
}

const statusOf = async (id: string) =>
  (await prisma.suggestion.findUniqueOrThrow({ where: { id } })).status;

const ageClaim = (id: string) =>
  prisma.suggestion.update({
    where: { id },
    data: { actedAt: new Date(Date.now() - SUGGESTION_CLAIM_STALE_MS - 1_000) },
  });

describe("an interrupted suggestion run (PostgreSQL)", () => {
  it("leaves a run in progress alone", async () => {
    const { ids } = await setup();
    await claimSuggestionForExecution(ids);

    const { suggestions } = await listScopedActionTimeline(
      { userId: ids.userId, agentProfile: null },
      { limit: 10 },
    );
    expect(suggestions[0]).toMatchObject({
      status: "EXECUTING",
      interrupted: false,
    });
    await expect(approveSuggestion(ids)).rejects.toThrow();
    await expect(rejectSuggestion(ids)).rejects.toThrow();
  });

  it("offers an old claim to the owner again, who can approve or reject it", async () => {
    const { ids } = await setup();
    await claimSuggestionForExecution(ids);
    await ageClaim(ids.suggestionId);

    const { suggestions } = await listScopedActionTimeline(
      { userId: ids.userId, agentProfile: null },
      { limit: 10 },
    );
    expect(suggestions[0].interrupted).toBe(true);

    // Running it again takes a new approval; the old one is spent.
    await expect(claimSuggestionForExecution(ids)).rejects.toThrow();
    expect((await approveSuggestion(ids)).status).toBe("APPROVED");
    await claimSuggestionForExecution(ids);
    await ageClaim(ids.suggestionId);
    expect((await rejectSuggestion(ids)).status).toBe("REJECTED");
  });

  it("commits the write and EXECUTED together, so a finished write is never offered again", async () => {
    const { ids, actor, canvas } = await setup();
    await claimSuggestionForExecution(ids);
    // The process could die right after this line.
    await createCanvasItemWrite({
      actor,
      canvasId: canvas.id,
      itemData: item,
      summary: "Add a note",
    });

    expect(await statusOf(ids.suggestionId)).toBe("EXECUTED");
    await expect(approveSuggestion(ids)).rejects.toThrow();
  });

  it("rolls every kind of write back when the claim was closed meanwhile", async () => {
    const { ids, actor, canvas } = await setup();
    const { item: note } = await createCanvasItemWrite({
      actor: { ...actor, claimedSuggestionId: null },
      canvasId: canvas.id,
      itemData: item,
      summary: "Seed",
    });
    await claimSuggestionForExecution(ids);
    await ageClaim(ids.suggestionId);
    await rejectSuggestion(ids);

    const lateWrites = [
      () =>
        createCanvasItemWrite({
          actor,
          canvasId: canvas.id,
          itemData: item,
          summary: "Late",
        }),
      () =>
        applyCanvasPiles({
          actor,
          canvasId: canvas.id,
          piles: [{ title: "Pile", itemIds: [note.id] }],
        }),
      () => archiveItems({ actor, itemIds: [note.id], summary: "Late" }),
    ];
    for (const write of lateWrites) {
      await expect(write()).rejects.toThrow();
    }

    const items = await prisma.canvasItem.findMany({
      where: { canvasId: canvas.id },
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: note.id, deletedAt: null });
    expect(await statusOf(ids.suggestionId)).toBe("REJECTED");
  });
});
