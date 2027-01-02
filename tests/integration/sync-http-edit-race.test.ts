/**
 * An edit saved over HTTP (or by an agent) while the canvas is open must
 * survive a keystroke that arrives before the sync server has reconciled it.
 */
import { randomBytes } from "crypto";
import * as Y from "yjs";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cache/canvas-cache", () => ({
  invalidateCanvasCache: vi.fn(async () => undefined),
}));

import { prisma } from "@/lib/db";
import { CanvasSyncEngine } from "@/lib/collaboration/sync/engine";
import {
  documentItems,
  readItemState,
} from "@/lib/collaboration/sync/document-items";
import { recordCanvasItemEvent } from "@/lib/collaboration/committed-events";
import { readPersistedCanvasDocument } from "@/lib/collaboration/sync/store";
import { parseCanvasItemContent } from "@/lib/validation/canvas-item";

afterAll(async () => {
  await prisma.$disconnect();
});

const TABLE = {
  columns: [
    { id: "c1", width: 120 },
    { id: "c2", width: 120 },
  ],
  rows: [{ id: "r1", height: 36 }],
  cells: { "r1:c1": "a", "r1:c2": "b" },
};
const note = (...lines: string[]) =>
  parseCanvasItemContent("NOTE", {
    formatVersion: 1,
    document: {
      type: "doc",
      content: lines.map((text) => ({
        type: "paragraph",
        content: [{ type: "text", text }],
      })),
    },
  });

async function openCanvas(type: "TABLE" | "NOTE", content: unknown) {
  const owner = await prisma.user.create({
    data: { email: `race-${randomBytes(8).toString("hex")}@example.com` },
  });
  const canvas = await prisma.canvas.create({
    data: { name: "Race", userId: owner.id },
  });
  const item = await prisma.canvasItem.create({
    data: {
      canvasId: canvas.id,
      type,
      positionX: 0,
      positionY: 0,
      width: 200,
      height: 100,
      content: content as never,
      createdById: owner.id,
    },
  });
  const engine = new CanvasSyncEngine({
    prisma,
    logger: { info() {}, warn() {}, error() {} },
  });
  const live = new Y.Doc();
  Y.applyUpdate(live, await engine.load(canvas.id));
  engine.attach(canvas.id, live);
  const client = new Y.Doc();
  Y.applyUpdate(client, Y.encodeStateAsUpdate(live));

  return {
    canvas,
    item,
    engine,
    live,
    client,
    /** What an HTTP or agent write commits. */
    save: (data: object, operation: "updated" | "deleted" = "updated") =>
      prisma.$transaction(async (tx) => {
        const row = await tx.canvasItem.update({
          where: { id: item.id },
          data: { ...data, version: { increment: 1 } },
        });
        await recordCanvasItemEvent(tx, {
          canvasId: canvas.id,
          actorId: owner.id,
          itemId: item.id,
          version: row.version,
          operation,
        });
      }),
    /** One change typed on the open canvas, sent to the sync server. */
    type: async (change: (map: Y.Map<unknown>) => void) => {
      const updates: Uint8Array[] = [];
      const collect = (bytes: Uint8Array) => updates.push(bytes);
      client.on("update", collect);
      client.transact(() => change(documentItems(client).get(item.id)!));
      client.off("update", collect);
      await engine.applyClientUpdate({
        canvasId: canvas.id,
        actorId: owner.id,
        update: Y.mergeUpdates(updates),
        origin: null,
      });
    },
    row: () => prisma.canvasItem.findUniqueOrThrow({ where: { id: item.id } }),
  };
}

type Open = Awaited<ReturnType<typeof openCanvas>>;

/** Rows, the live document and the stored document all hold the same. */
async function expectInStep(open: Open) {
  const { content } = await open.row();
  expect(
    readItemState(open.item.id, documentItems(open.live).get(open.item.id))
      ?.content,
  ).toEqual(content);
  const stored = await readPersistedCanvasDocument(prisma, open.canvas.id);
  expect(
    readItemState(open.item.id, documentItems(stored!.doc).get(open.item.id))
      ?.content,
  ).toEqual(content);
}

const setCell = (key: string, value: string) => (map: Y.Map<unknown>) =>
  (map.get("cells") as Y.Map<unknown>).set(key, value);

describe("a keystroke right after an HTTP save", () => {
  it("keeps both changes of a table", async () => {
    const open = await openCanvas(
      "TABLE",
      parseCanvasItemContent("TABLE", TABLE),
    );
    // An earlier keystroke of its own is not a change made elsewhere.
    await open.type(setCell("r1:c2", "ty"));
    await open.save({
      content: parseCanvasItemContent("TABLE", {
        ...TABLE,
        cells: { "r1:c1": "saved over HTTP", "r1:c2": "ty" },
      }) as never,
    });
    await open.type(setCell("r1:c2", "typed"));

    const expected = { "r1:c1": "saved over HTTP", "r1:c2": "typed" };
    expect((await open.row()).content).toMatchObject({ cells: expected });
    await expectInStep(open);
    // Nothing is left to apply, and applying again changes nothing.
    const { version } = await open.row();
    await open.engine.catchUp(open.canvas.id);
    await open.engine.catchUp(open.canvas.id);
    expect(await open.row()).toMatchObject({
      version,
      content: { cells: expected },
    });
    await expectInStep(open);
  });

  it("keeps both changes of a note", async () => {
    const open = await openCanvas("NOTE", note("first", "second"));
    await open.save({ content: note("first, by an agent", "second") as never });
    await open.type((map) => {
      const second = (map.get("text") as Y.XmlFragment).get(1) as Y.XmlElement;
      (second.get(0) as Y.XmlText).insert(6, ", typed");
    });
    expect((await open.row()).content).toMatchObject({
      plainText: expect.stringMatching(/^first, by an agent\s+second, typed$/),
    });
    await expectInStep(open);
  });

  it("leaves a card deleted elsewhere in Trash and out of the document", async () => {
    const open = await openCanvas(
      "TABLE",
      parseCanvasItemContent("TABLE", TABLE),
    );
    await open.save({ deletedAt: new Date() }, "deleted");
    await open.type(setCell("r1:c2", "typed"));
    expect((await open.row()).deletedAt).not.toBeNull();
    expect(documentItems(open.live).has(open.item.id)).toBe(false);
  });

  it("stores neither half when the typed change is refused", async () => {
    const open = await openCanvas(
      "TABLE",
      parseCanvasItemContent("TABLE", TABLE),
    );
    const saved = parseCanvasItemContent("TABLE", {
      ...TABLE,
      cells: { "r1:c1": "saved over HTTP", "r1:c2": "b" },
    });
    await open.save({ content: saved as never });
    await expect(
      open.type((map) => map.set("unknown-field", 1)),
    ).rejects.toThrow();
    expect((await open.row()).content).toEqual(saved);
    // The save still reaches the open canvas, as it would have without it.
    await open.engine.catchUp(open.canvas.id);
    await expectInStep(open);
  });
});
