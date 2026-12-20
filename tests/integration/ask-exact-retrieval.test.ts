import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { nearestOwnedItemIds, type AskScopeFilter } from "@/lib/ai/ask";

const logger = createLogger("ask-exact-retrieval-fixture");

afterAll(() => prisma.$disconnect());

describe("exact paged embedding retrieval on PostgreSQL", () => {
  it("matches the full reference past 2,000 rows, excludes closer out-of-scope vectors and orders ties", async () => {
    const suffix = randomUUID();
    const user = await prisma.user.create({
      data: { email: `embedding-${suffix}@example.com` },
    });
    const outsider = await prisma.user.create({
      data: { email: `embedding-other-${suffix}@example.com` },
    });
    try {
      const owned = await prisma.canvas.create({
        data: { userId: user.id, name: "Eligible" },
      });
      const otherCanvas = await prisma.canvas.create({
        data: { userId: user.id, name: "Outside canvas" },
      });
      const foreign = await prisma.canvas.create({
        data: { userId: outsider.id, name: "Other account" },
      });
      const count = 2_503;
      const items = Array.from({ length: count }, (_, index) => ({
        id: `${suffix}-${String(index).padStart(5, "0")}`,
        canvasId:
          index === 2_502
            ? foreign.id
            : index >= 2_500
              ? otherCanvas.id
              : owned.id,
        createdById: index === 2_502 ? outsider.id : user.id,
        type: "NOTE" as const,
        positionX: 0,
        positionY: 0,
        width: 100,
        height: 100,
        content: { text: "Fixture" },
        tags: index === 2_500 || index === 2_501 ? [] : ["eligible"],
      }));
      await prisma.canvasItem.createMany({ data: items });
      await prisma.itemEmbedding.createMany({
        data: items.map((item, index) => ({
          id: `embedding-${item.id}`,
          itemId: item.id,
          provider: "reference",
          model: "model-1",
          contentHash: "fixture",
          vector:
            index >= 2_500 ? [1, 0] : index >= 2_498 ? [1, 0.1] : [0.2, 1],
        })),
      });
      // A different provider/model's closer match must never enter the scan.
      await prisma.itemEmbedding.createMany({
        data: [
          {
            itemId: items[0]!.id,
            provider: "other",
            model: "model-1",
            contentHash: "fixture",
            vector: [1, 0],
          },
          {
            itemId: items[1]!.id,
            provider: "reference",
            model: "other",
            contentHash: "fixture",
            vector: [1, 0],
          },
        ],
      });
      for (const scope of [
        { kind: "canvas", canvasId: owned.id },
        { kind: "tag", tag: "eligible" },
      ] satisfies AskScopeFilter[]) {
        const reference = await prisma.itemEmbedding.findMany({
          where: {
            provider: "reference",
            model: "model-1",
            item: {
              deletedAt: null,
              canvas: { userId: user.id, isTemplate: false, deletedAt: null },
              ...(scope.kind === "canvas"
                ? { canvasId: scope.canvasId }
                : { tags: { has: scope.tag } }),
            },
          },
        });
        const score = (vector: unknown) => {
          const [x, y] = vector as number[];
          return x! / Math.hypot(x!, y!);
        };
        const expected = reference
          .sort(
            (a, b) =>
              score(b.vector) - score(a.vector) ||
              a.itemId.localeCompare(b.itemId),
          )
          .slice(0, 5)
          .map((row) => row.itemId);
        const started = performance.now();
        const before = process.memoryUsage().rss;
        const actual = await nearestOwnedItemIds(
          user.id,
          { provider: "reference", model: "model-1", vector: [1, 0] },
          5,
          scope,
        );
        logger.info({
          fixture: "embedding-retrieval",
          rows: reference.length,
          elapsedMs: performance.now() - started,
          rssDelta: process.memoryUsage().rss - before,
        });
        expect(actual).toEqual(expected);
        expect(actual[0]).toBe(items[2_498]!.id);
      }
    } finally {
      await prisma.canvas.deleteMany({
        where: { userId: { in: [user.id, outsider.id] } },
      });
      await prisma.user.deleteMany({
        where: { id: { in: [user.id, outsider.id] } },
      });
    }
  }, 60_000);
});
