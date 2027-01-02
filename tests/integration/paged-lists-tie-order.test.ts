/**
 * Lists read page by page show every row exactly once, also when many rows
 * tie on the sorted value, as cards of one import or one bulk delete do.
 */
import { randomBytes } from "crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const session = vi.hoisted(() => ({ user: { id: "", email: "" } }));
vi.mock("@/lib/cache/redis-client", () => ({ getRedisClient: () => null }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => session) }));

import { prisma } from "@/lib/db";
import { GET as search } from "@/app/api/v1/search/route";
import { GET as trash } from "@/app/api/v1/trash/route";
import { GET as comments } from "@/app/api/v1/items/[itemId]/comments/route";

afterAll(async () => {
  await prisma.$disconnect();
});

const COUNT = 180;

async function seed(extra: object = {}) {
  const user = await prisma.user.create({
    data: { email: `ties-${randomBytes(8).toString("hex")}@example.com` },
  });
  session.user = { id: user.id, email: user.email };
  const canvas = await prisma.canvas.create({
    data: { name: "Import", userId: user.id },
  });
  await prisma.canvasItem.createMany({
    data: Array.from({ length: COUNT }, (_, index) => ({
      canvasId: canvas.id,
      type: "BOOKMARK" as const,
      positionX: 0,
      positionY: 0,
      width: 200,
      height: 100,
      content: { url: `https://e.example/${index}`, title: "zebra crossing" },
      createdById: user.id,
      ...extra,
    })),
  });
  return { user, canvas };
}

async function readAll<T>(
  read: (offset: number) => Promise<Response>,
  rows: (body: never) => T[],
) {
  const seen: T[] = [];
  for (let offset = 0; offset < COUNT * 2; offset += 20) {
    const body = await (await read(offset)).json();
    seen.push(...rows(body as never));
    if (!body.pagination.hasMore) break;
  }
  return seen;
}

describe("paged lists with ties", () => {
  it("search shows every match once", async () => {
    await seed();
    const seen = await readAll(
      (offset) =>
        search(
          new Request(
            `http://localhost/api/v1/search?q=zebra&limit=20&offset=${offset}`,
          ),
        ),
      (body: { results: Array<{ itemId: string }> }) =>
        body.results.map((row) => row.itemId),
    );
    expect(seen).toHaveLength(COUNT);
    expect(new Set(seen).size).toBe(COUNT);
  });

  it("Trash shows every card once", async () => {
    await seed({ deletedAt: new Date() });
    const seen = await readAll(
      (offset) =>
        trash(
          new NextRequest(
            `http://localhost/api/v1/trash?limit=20&offset=${offset}`,
          ),
        ),
      (body: { items: Array<{ id: string }> }) =>
        body.items.map((row) => row.id),
    );
    expect(seen).toHaveLength(COUNT);
    expect(new Set(seen).size).toBe(COUNT);
  });

  it("a card shows every comment once, in the same order on every page", async () => {
    const { user, canvas } = await seed();
    const item = await prisma.canvasItem.findFirstOrThrow({
      where: { canvasId: canvas.id },
    });
    const ids = Array.from({ length: COUNT }, () =>
      randomBytes(12).toString("hex"),
    );
    await prisma.comment.createMany({
      data: ids.map((id) => ({
        id,
        itemId: item.id,
        userId: user.id,
        content: "Same moment",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      })),
    });
    const seen = await readAll(
      (offset) =>
        comments(
          new NextRequest(
            `http://localhost/api/v1/items/${item.id}/comments?limit=20&offset=${offset}`,
          ),
          { params: Promise.resolve({ itemId: item.id }) },
        ),
      (body: { comments: Array<{ id: string }> }) =>
        body.comments.map((row) => row.id),
    );
    expect(seen).toEqual([...ids].sort());
  });
});
