/**
 * "Newest edit first" counts edits of the cards, and not looking around.
 */
import { randomBytes } from "crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ user: { id: "", email: "" } }));
vi.mock("@/lib/cache/redis-client", () => ({ getRedisClient: () => null }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => session) }));

import { prisma } from "@/lib/db";
import { GET as listCanvases } from "@/app/api/v1/canvases/route";
import { PATCH as patchCanvas } from "@/app/api/v1/canvases/[canvasId]/route";
import {
  recordCanvasItemEvent,
  recordCanvasItemEventsBatch,
} from "@/lib/collaboration/committed-events";

afterAll(async () => {
  await prisma.$disconnect();
});

const LONG_AGO = new Date("2026-01-01T00:00:00.000Z");
let older = "";

beforeEach(async () => {
  const user = await prisma.user.create({
    data: { email: `edited-${randomBytes(8).toString("hex")}@example.com` },
  });
  session.user = { id: user.id, email: user.email };
  older = (
    await prisma.canvas.create({
      data: { name: "older", userId: user.id, updatedAt: LONG_AGO },
    })
  ).id;
  await prisma.canvas.create({
    data: {
      name: "newer",
      userId: user.id,
      updatedAt: new Date(LONG_AGO.getTime() + 60_000),
    },
  });
});

const names = async () =>
  (
    await (
      await listCanvases(new Request("http://localhost/api/v1/canvases"))
    ).json()
  ).canvases.map((canvas: { name: string }) => canvas.name);
const editedAt = async () =>
  (await prisma.canvas.findUniqueOrThrow({ where: { id: older } })).updatedAt;
const edit = (version = 1) => ({
  canvasId: older,
  actorId: session.user.id,
  itemId: "cjld2cjxh0000qzrmn831i7rn",
  version,
  operation: "updated" as const,
});

describe("newest edit first", () => {
  it("puts a canvas first once one of its cards was edited", async () => {
    expect(await names()).toEqual(["newer", "older"]);
    const before = Date.now();
    await recordCanvasItemEvent(prisma, edit());
    expect(await names()).toEqual(["older", "newer"]);
    const first = await editedAt();
    // Stored as UTC like every other time, whatever the session's zone.
    expect(Math.abs(first.getTime() - before)).toBeLessThan(60_000);

    // Typing on does not rewrite the indexed time with every keystroke.
    await recordCanvasItemEventsBatch(prisma, [edit(2), edit(3)]);
    expect(await editedAt()).toEqual(first);
  });

  it("does not count panning, zooming or a routine link refresh", async () => {
    const response = await patchCanvas(
      new Request(`http://localhost/api/v1/canvases/${older}`, {
        method: "PATCH",
        body: JSON.stringify({
          defaultViewport: { zoomLevel: 2, panX: 5, panY: 6 },
        }),
      }),
      { params: Promise.resolve({ canvasId: older }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ zoomLevel: 2, panX: 5 });
    await recordCanvasItemEvent(prisma, { ...edit(), background: true });
    expect(await editedAt()).toEqual(LONG_AGO);
    expect(await names()).toEqual(["newer", "older"]);
  });
});
