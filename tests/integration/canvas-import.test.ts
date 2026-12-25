import { randomBytes } from "crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";

const session = vi.hoisted(() => ({ user: { id: "", email: "" } }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => session) }));

import { POST } from "@/app/api/v1/canvases/import/route";
import { toJsonCanvas } from "@/lib/canvas-formats/json-canvas";
import type { CanvasItem } from "@/types/canvas";

afterAll(async () => {
  await prisma.$disconnect();
});

async function signIn() {
  const tag = randomBytes(6).toString("hex");
  const user = await prisma.user.create({
    data: { email: `canvas-import-${tag}@example.com` },
  });
  session.user = { id: user.id, email: user.email };
  return user;
}

function upload(contents: string, fileName: string, name?: string) {
  const form = new FormData();
  form.append("file", new File([contents], fileName));
  if (name) form.append("name", name);
  return POST(
    new NextRequest("http://localhost/api/v1/canvases/import", {
      method: "POST",
      body: form,
    }),
  );
}

describe("opening canvas files (IMP-096)", () => {
  it("creates a new canvas from a .canvas file with linked items, in one go", async () => {
    const user = await signIn();
    const file = {
      nodes: [
        {
          id: "g",
          type: "group",
          x: -50,
          y: -50,
          width: 900,
          height: 400,
          label: "Trip",
        },
        {
          id: "a",
          type: "text",
          x: 0,
          y: 0,
          width: 250,
          height: 60,
          text: "Flights",
          color: "4",
        },
        {
          id: "b",
          type: "link",
          x: 400,
          y: 0,
          width: 250,
          height: 60,
          url: "https://example.com",
        },
        {
          id: "c",
          type: "file",
          x: 0,
          y: 200,
          width: 250,
          height: 60,
          file: "Notes/secret.md",
        },
      ],
      edges: [{ id: "e", fromNode: "a", toNode: "b", label: "then" }],
    };
    const response = await upload(JSON.stringify(file), "Trip.canvas");
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body).toMatchObject({
      name: "Trip",
      format: "json-canvas",
      itemCount: 4,
      brought: { notes: 1, links: 1, "groups and frames": 1, arrows: 1 },
      leftOut: { "files from the author's computer": 1 },
    });

    const canvas = await prisma.canvas.findUniqueOrThrow({
      where: { id: body.canvasId },
      include: { items: true },
    });
    expect(canvas.userId).toBe(user.id);
    const note = canvas.items.find((item) => item.type === "NOTE")!;
    expect(note).toMatchObject({ positionX: 0, positionY: 0, width: 250 });
    expect(note.content).toMatchObject({
      plainText: "Flights",
      color: "green",
    });
    // The arrow is a real link (IMP-095).
    const links = await prisma.itemConnection.findMany({
      where: { canvasId: canvas.id },
    });
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ fromId: note.id, label: "then" });
    expect(
      await prisma.canvasEvent.count({ where: { canvasId: canvas.id } }),
    ).toBe(4);

    // Exported again, it holds the same notes, links, groups and arrows.
    const again = toJsonCanvas(canvas.items as unknown as CanvasItem[]);
    expect(again.file.nodes.map((node) => node.type).sort()).toEqual([
      "group",
      "link",
      "text",
    ]);
    expect(again.file.edges).toHaveLength(1);
  });

  it("opens an .excalidraw drawing under the chosen name", async () => {
    await signIn();
    const drawing = {
      type: "excalidraw",
      version: 2,
      elements: [
        { id: "r", type: "rectangle", x: 0, y: 0, width: 100, height: 50 },
        {
          id: "d",
          type: "freedraw",
          x: 0,
          y: 100,
          points: [
            [0, 0],
            [5, 5],
          ],
        },
      ],
    };
    const response = await upload(
      JSON.stringify(drawing),
      "sketch.excalidraw",
      "My sketch",
    );
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body).toMatchObject({
      name: "My sketch",
      format: "excalidraw",
      brought: { shapes: 1, "free drawings": 1 },
    });
  });

  it("refuses files it cannot read, and creates nothing", async () => {
    const user = await signIn();
    const notJson = await upload("hello", "a.canvas");
    expect(notJson.status).toBe(400);
    const empty = await upload(
      JSON.stringify({
        nodes: [
          {
            id: "f",
            type: "file",
            x: 0,
            y: 0,
            width: 1,
            height: 1,
            file: "/etc/passwd",
          },
        ],
      }),
      "a.canvas",
    );
    expect(empty.status).toBe(400);
    expect(await prisma.canvas.count({ where: { userId: user.id } })).toBe(0);
  });

  it("restores a Memoria JSON backup into a fresh account (IMP-159)", async () => {
    const owner = await signIn();
    const source = await prisma.canvas.create({
      data: { name: "Source", userId: owner.id },
    });
    const make = (data: {
      type: "NOTE" | "BOOKMARK" | "ARROW" | "IMAGE" | "POLL";
      positionX: number;
      positionY: number;
      content: object;
      tags?: string[];
      zIndex?: number;
    }) =>
      prisma.canvasItem.create({
        data: {
          canvasId: source.id,
          width: 200,
          height: 100,
          createdById: owner.id,
          ...data,
        },
      });
    const note = await make({
      type: "NOTE",
      positionX: 0,
      positionY: 0,
      content: { text: "<p>Flights</p>", plainText: "Flights" },
      tags: ["travel"],
      zIndex: 1,
    });
    const far = await make({
      type: "BOOKMARK",
      positionX: 80_000,
      positionY: -30_000,
      content: { url: "https://example.com/hotel", title: "Hotel" },
      zIndex: 2,
    });
    await make({
      type: "ARROW",
      positionX: 0,
      positionY: 0,
      content: { startItemId: note.id, endItemId: far.id },
      zIndex: 0,
    });
    await make({
      type: "IMAGE",
      positionX: 10,
      positionY: 10,
      content: { url: "/api/v1/uploads/x/file", filename: "beach.png" },
    });
    await make({
      type: "POLL",
      positionX: 400,
      positionY: 0,
      content: {
        question: "Hotel or camping?",
        options: [
          { id: "a", text: "Hotel" },
          { id: "b", text: "Camping" },
        ],
      },
    });
    const items = await prisma.canvasItem.findMany({
      where: { canvasId: source.id },
    });
    // The same shape exportToJSON writes.
    const backup = JSON.stringify({
      version: 1,
      canvasId: source.id,
      name: "Source",
      exportedAt: new Date().toISOString(),
      items,
      links: [],
      polls: [],
    });

    const reader = await signIn();
    const response = await upload(backup, "Source.json");
    expect(response.status).toBe(201);
    const result = await response.json();
    expect(result).toMatchObject({ format: "memoria", itemCount: 4 });
    expect(result.leftOut).toEqual({ images: 1 });

    const restored = await prisma.canvas.findUniqueOrThrow({
      where: { id: result.canvasId },
      include: { items: true },
    });
    expect(restored.userId).toBe(reader.id);
    const byType = (type: string) =>
      restored.items.filter((entry) => entry.type === type);
    expect(byType("NOTE")[0]).toMatchObject({ tags: ["travel"] });
    expect(byType("BOOKMARK")[0]).toMatchObject({
      positionX: 80_000,
      positionY: -30_000,
    });
    const arrow = byType("ARROW")[0]!.content as {
      startItemId: string;
      endItemId: string;
    };
    expect(arrow.startItemId).toBe(byType("NOTE")[0]!.id);
    expect(arrow.endItemId).toBe(byType("BOOKMARK")[0]!.id);
    expect(byType("POLL")).toHaveLength(1);
    // The source rows are untouched and no id was reused.
    const sourceIds = new Set(items.map((entry) => entry.id));
    expect(restored.items.some((entry) => sourceIds.has(entry.id))).toBe(false);

    // A newer backup version is refused and creates nothing.
    const before = await prisma.canvas.count({ where: { userId: reader.id } });
    const newer = await upload(
      JSON.stringify({ ...JSON.parse(backup), version: 2 }),
      "Source.json",
    );
    expect(newer.status).toBe(400);
    expect(await prisma.canvas.count({ where: { userId: reader.id } })).toBe(
      before,
    );
  });
});
