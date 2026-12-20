/**
 * IMP-167 — enabled polls appear in every canvas read (list, viewport,
 * summary, geometry, search) against real PostgreSQL, and disabled polls are
 * hidden from all of them alike.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type * as ProductSurfaces from "@/lib/product-surfaces";
import type { LaunchCapability } from "@/lib/product-surfaces";

const state = vi.hoisted(() => ({ userId: "", email: "", polls: true }));

vi.mock("@/lib/api/auth", () => ({
  requireAuth: async () => ({ userId: state.userId, email: state.email }),
  requireCanvasAccess: async () => "OWNER",
}));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@/lib/product-surfaces", async (importOriginal) => {
  const actual = await importOriginal<typeof ProductSurfaces>();
  return {
    ...actual,
    isLaunchCapabilityEnabled: (capability: string) =>
      capability === "polls"
        ? state.polls
        : actual.isLaunchCapabilityEnabled(capability as LaunchCapability),
  };
});

import { prisma } from "@/lib/db";
import { GET as listItems } from "@/app/api/v1/canvas-items/route";
import { GET as summary } from "@/app/api/v1/canvas-items/summary/route";
import { GET as geometry } from "@/app/api/v1/canvas-items/geometry/route";
import { GET as search } from "@/app/api/v1/canvas-items/search/route";

afterAll(async () => {
  await prisma.$disconnect();
});

beforeEach(() => {
  state.polls = true;
});

const poll = {
  question: "Lunch spot?",
  options: [
    { id: "a", text: "Pizza", votes: 0 },
    { id: "b", text: "Sushi", votes: 0 },
  ],
};

async function canvasWith(withNote: boolean) {
  const user = await prisma.user.create({
    data: { email: `poll-reads-${Date.now()}-${Math.random()}@example.com` },
  });
  state.userId = user.id;
  state.email = user.email;
  const canvas = await prisma.canvas.create({
    data: { name: "Polls", userId: user.id },
  });
  if (withNote)
    await prisma.canvasItem.create({
      data: {
        canvasId: canvas.id,
        type: "SHAPE",
        positionX: 10,
        positionY: 10,
        width: 40,
        height: 40,
        content: { shapeType: "star" },
        createdById: user.id,
      },
    });
  // Far off-screen from the viewport read below.
  const pollItem = await prisma.canvasItem.create({
    data: {
      canvasId: canvas.id,
      type: "POLL",
      positionX: 50_000,
      positionY: 50_000,
      width: 300,
      height: 200,
      content: poll,
      createdById: user.id,
    },
  });
  return { canvas, pollItem };
}

async function json(response: Response) {
  expect(response.status).toBe(200);
  return response.json();
}

async function readAll(canvasId: string) {
  const base = "http://localhost/api/v1/canvas-items";
  const list = await json(
    await listItems(new NextRequest(`${base}?canvasId=${canvasId}`)),
  );
  const viewport = await json(
    await listItems(
      new NextRequest(
        `${base}?canvasId=${canvasId}&minX=49000&maxX=51000&minY=49000&maxY=51000`,
      ),
    ),
  );
  const summed = await json(
    await summary(new NextRequest(`${base}/summary?canvasId=${canvasId}`)),
  );
  const geo = await json(
    await geometry(new Request(`${base}/geometry?canvasId=${canvasId}`)),
  );
  const found = await json(
    await search(new Request(`${base}/search?canvasId=${canvasId}&q=Lunch`)),
  );
  const ids = (body: { items?: Array<{ id: string }>; data?: unknown }) =>
    ((body.items ?? body.data) as Array<{ id: string }>).map((i) => i.id);
  return {
    list: ids(list),
    viewport: ids(viewport),
    count: summed.count as number,
    geometry: (geo.items as Array<{ id: string }>).map((i) => i.id),
    search: found.itemIds as string[],
  };
}

describe("poll availability across canvas reads (IMP-167)", () => {
  it("lists a poll-only canvas in every read while polls are enabled", async () => {
    const { canvas, pollItem } = await canvasWith(false);
    expect(await readAll(canvas.id)).toEqual({
      list: [pollItem.id],
      viewport: [pollItem.id],
      count: 1,
      geometry: [pollItem.id],
      search: [pollItem.id],
    });
  });

  it("includes an off-screen poll on a mixed canvas and hides it when disabled", async () => {
    const { canvas, pollItem } = await canvasWith(true);
    const enabled = await readAll(canvas.id);
    expect(enabled.list).toContain(pollItem.id);
    expect(enabled.list).toHaveLength(2);
    expect(enabled.count).toBe(2);
    expect(enabled.geometry).toContain(pollItem.id);
    expect(enabled.viewport).toEqual([pollItem.id]);

    state.polls = false;
    const disabled = await readAll(canvas.id);
    expect(disabled.list).toHaveLength(1);
    expect(disabled.list).not.toContain(pollItem.id);
    expect(disabled.viewport).toEqual([]);
    expect(disabled.count).toBe(1);
    expect(disabled.geometry).not.toContain(pollItem.id);
    expect(disabled.search).toEqual([]);
  });
});
