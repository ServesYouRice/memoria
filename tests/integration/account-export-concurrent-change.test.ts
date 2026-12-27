import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { buildArchive } from "@/lib/account-export/outbox-handler";
import { ACCOUNT_EXPORT_PAGE_SIZE } from "@/lib/account-export/constants";
import { writePrivateUploadObject } from "@/lib/uploads/private-storage";

/**
 * An export reads page by page while the person keeps working. A row that is
 * deleted, or leaves the section, right after its page was read must not take
 * any other row out of the archive.
 */

const ROWS = ACCOUNT_EXPORT_PAGE_SIZE * 2 + 5;
const FAR_FUTURE = new Date("2099-01-01T00:00:00.000Z");

/** Every paged section: its record type, its model and the row's key. */
const SECTIONS = [
  ["workspace", "Workspace", "id"],
  ["canvas", "Canvas", "id"],
  ["canvasItem", "CanvasItem", "id"],
  ["itemPageCopy", "ItemPageCopy", "itemId"],
  ["itemPageCapture", "ItemPageCapture", "itemId"],
  ["itemTranscript", "ItemTranscript", "itemId"],
  ["itemVideoNote", "ItemVideoNote", "id"],
  ["itemPlacement", "ItemPlacement", "id"],
  ["itemConnection", "ItemConnection", "id"],
  ["itemReminder", "ItemReminder", "id"],
  ["canvasShare", "CanvasShare", "id"],
  ["comment", "Comment", "id"],
  ["activity", "Activity", "id"],
  ["uploadMetadata", "UploadAsset", "id"],
] as const;

type AnyDelegate = {
  findMany(args: unknown): Promise<Array<Record<string, string>>>;
  delete(args: unknown): Promise<unknown>;
};
const delegate = (model: string) =>
  (prisma as unknown as Record<string, AnyDelegate>)[
    model.charAt(0).toLowerCase() + model.slice(1)
  ]!;

let root: string;
let run: string;
let userId: string;
let otherId: string;
let exportId: string;
let otherCanvasId: string;

const key = (kind: string, index: number) =>
  `${run}-${kind}-${String(index).padStart(3, "0")}`;
const rows = <T>(make: (index: number) => T) =>
  Array.from({ length: ROWS }, (_, index) => make(index));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "memoria-export-change-"));
  vi.stubEnv("UPLOAD_LOCAL_DIR", root);
  run = randomBytes(6).toString("hex");
  [userId, otherId] = [`${run}-owner`, `${run}-other`];
  await prisma.user.createMany({
    data: [userId, otherId].map((id) => ({ id, email: `${id}@example.com` })),
  });
  await prisma.workspace.createMany({
    data: rows((i) => ({ id: key("space", i), name: `Space ${i}`, userId })),
  });
  await prisma.canvas.createMany({
    data: rows((i) => ({ id: key("canvas", i), name: `Board ${i}`, userId })),
  });
  otherCanvasId = `${run}-foreign`;
  await prisma.canvas.create({
    data: { id: otherCanvasId, name: "Theirs", userId: otherId },
  });
  // The last canvas holds everything, so no page ends on it.
  const canvasId = key("canvas", ROWS - 1);
  const itemId = (i: number) => key("item", i);
  await prisma.canvasItem.createMany({
    data: rows((i) => ({
      id: itemId(i),
      canvasId,
      type: "NOTE" as const,
      positionX: 0,
      positionY: 0,
      width: 100,
      height: 100,
      content: { text: `Note ${i}` },
      createdById: userId,
    })),
  });
  const saved = (i: number) => ({
    itemId: itemId(i),
    userId,
    url: "https://example.com/",
  });
  await prisma.itemPageCopy.createMany({
    data: rows((i) => ({ ...saved(i), text: "Words" })),
  });
  await prisma.itemPageCapture.createMany({
    data: rows((i) => ({ ...saved(i), capturedAt: new Date() })),
  });
  await prisma.itemTranscript.createMany({
    data: rows((i) => ({
      ...saved(i),
      text: "Words",
      source: "PASTED" as const,
    })),
  });
  const lastItem = itemId(ROWS - 1);
  await prisma.itemVideoNote.createMany({
    data: rows((i) => ({
      id: key("moment", i),
      itemId: lastItem,
      authorId: userId,
      seconds: i,
      text: "Moment",
    })),
  });
  await prisma.itemPlacement.createMany({
    data: rows((i) => ({
      id: key("placement", i),
      itemId: lastItem,
      canvasId: key("canvas", i),
      positionX: 0,
      positionY: 0,
      width: 100,
      height: 100,
      createdById: userId,
    })),
  });
  await prisma.itemConnection.createMany({
    data: rows((i) => ({
      id: key("connection", i),
      canvasId,
      fromId: lastItem,
      toId: itemId(i),
    })),
  });
  await prisma.itemReminder.createMany({
    data: rows((i) => ({
      id: key("reminder", i),
      userId,
      itemId: itemId(i),
      remindAt: FAR_FUTURE,
    })),
  });
  await prisma.canvasShare.createMany({
    data: rows((i) => ({
      id: key("share", i),
      canvasId,
      email: `${key("guest", i)}@example.com`,
    })),
  });
  await prisma.comment.createMany({
    data: rows((i) => ({
      id: key("comment", i),
      itemId: lastItem,
      userId,
      content: "Comment",
    })),
  });
  await prisma.activity.createMany({
    data: rows((i) => ({
      id: key("activity", i),
      userId,
      type: "CANVAS_CREATED" as const,
    })),
  });
  const bytes = Buffer.from("file");
  const storageKey = (i: number) => `uploads/${userId}/${i}.txt`;
  for (let i = 0; i < ROWS; i += 1)
    await writePrivateUploadObject("local", storageKey(i), bytes, "text/plain");
  await prisma.uploadAsset.createMany({
    data: rows((i) => ({
      id: key("upload", i),
      userId,
      canvasId,
      storageKey: storageKey(i),
      storageMode: "local",
      filename: `${i}.txt`,
      mimeType: "text/plain",
      size: bytes.length,
      status: "ACTIVE" as const,
    })),
  });
  exportId = (
    await prisma.accountExport.create({
      data: { userId, storageMode: "local", expiresAt: FAR_FUTURE },
    })
  ).id;
});

afterEach(async () => {
  await prisma.canvas.deleteMany({
    where: { userId: { in: [userId, otherId] } },
  });
  await prisma.user.deleteMany({ where: { id: { in: [userId, otherId] } } });
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

afterAll(() => prisma.$disconnect());

/** Exports the account; `change` runs once per model after its first page. */
async function exportWhile(
  change: (model: string, lastRow: Record<string, string>) => Promise<unknown>,
) {
  const changed = new Set<string>();
  const client = prisma.$extends({
    query: {
      $allModels: {
        async findMany({ model, args, query }) {
          const page = (await query(args)) as Array<Record<string, string>>;
          if (page.length === ACCOUNT_EXPORT_PAGE_SIZE && !changed.has(model)) {
            changed.add(model);
            await change(model, page.at(-1)!);
          }
          return page as never;
        },
      },
    },
  });
  const outputPath = join(root, "account.jsonl.gz");
  await buildArchive(client as unknown as PrismaClient, {
    exportId,
    userId,
    outputPath,
  });
  const records = gunzipSync(await readFile(outputPath))
    .toString("utf8")
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as {
          recordType: string;
          value: Record<string, string>;
        },
    );
  return { records, changed };
}

describe("account export while the account changes (PostgreSQL)", () => {
  it("keeps every remaining row when the last row of a page is deleted", async () => {
    const { records, changed } = await exportWhile((model, last) => {
      const field = "itemId" in last && !("id" in last) ? "itemId" : "id";
      return delegate(model).delete({ where: { [field]: last[field] } });
    });

    const missing: Record<string, number> = {};
    for (const [recordType, model, field] of SECTIONS) {
      expect(changed, model).toContain(model);
      const remaining = await delegate(model).findMany({
        where: { [field]: { startsWith: `${run}-` } },
        select: { [field]: true },
      });
      const exported = records
        .filter((record) => record.recordType === recordType)
        .map((record) => record.value[field]);
      expect(new Set(exported).size, recordType).toBe(exported.length);
      const lost = remaining.filter(
        (row) => row[field] !== otherCanvasId && !exported.includes(row[field]),
      );
      if (lost.length > 0) missing[recordType] = lost.length;
    }
    expect(missing).toEqual({});
  }, 60_000);

  it("keeps the next row when the last row of a page moves to another account", async () => {
    let movedId = "";
    const { records } = await exportWhile(async (model, last) => {
      if (model !== "CanvasItem") return;
      movedId = last.id!;
      await prisma.canvasItem.update({
        where: { id: movedId },
        data: { canvasId: otherCanvasId },
      });
    });

    expect(movedId).not.toBe("");
    expect(
      records
        .filter((record) => record.recordType === "canvasItem")
        .map((record) => record.value.id),
    ).toEqual(rows((i) => key("item", i)));
  }, 60_000);
});
