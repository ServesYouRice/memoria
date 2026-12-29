/**
 * A preview file is written before the canvas names it. Whatever happens in
 * between, no file may stay that neither the canvas nor a deletion knows.
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type * as PrivateStorage from "@/lib/uploads/private-storage";

const auth = vi.hoisted(() => ({ userId: "", email: "" }));
vi.mock("@/lib/api/auth", () => ({ requireAuth: async () => ({ ...auth }) }));
const storage = vi.hoisted(() => ({
  written: undefined as undefined | (() => Promise<unknown>),
}));
vi.mock("@/lib/uploads/private-storage", async (original) => {
  const real = await original<typeof PrivateStorage>();
  return {
    ...real,
    writePrivateUploadObject: async (
      ...args: Parameters<typeof real.writePrivateUploadObject>
    ) => {
      await real.writePrivateUploadObject(...args);
      const { written } = storage;
      storage.written = undefined;
      await written?.();
    },
  };
});

import { DELETE, POST } from "@/app/api/v1/canvases/[canvasId]/thumbnail/route";
import { purgeCanvas } from "@/lib/canvas/purge-canvas";
import { prisma } from "@/lib/db";
import { createMaintenanceRetentionHandler } from "@/lib/retention/outbox-handler";
import {
  createThumbnailDeleteHandler,
  createThumbnailStoreHandler,
} from "@/lib/thumbnails/outbox-handler";

let root: string;
const before = {
  UPLOAD_STORAGE: process.env.UPLOAD_STORAGE,
  UPLOAD_LOCAL_DIR: process.env.UPLOAD_LOCAL_DIR,
};
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "memoria-preview-"));
  process.env.UPLOAD_STORAGE = "local";
  process.env.UPLOAD_LOCAL_DIR = root;
});
afterAll(async () => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(root, { recursive: true, force: true });
  await prisma.$disconnect();
});

let canvasId: string;
beforeEach(async () => {
  storage.written = undefined;
  const user = await prisma.user.create({
    data: { email: `preview-${randomBytes(6).toString("hex")}@example.com` },
  });
  Object.assign(auth, { userId: user.id, email: user.email });
  const canvas = await prisma.canvas.create({
    data: { name: "Board", userId: user.id },
  });
  canvasId = canvas.id;
  await edit();
});

const edit = () =>
  prisma.canvasEvent.create({
    data: {
      canvasId,
      actorId: auth.userId,
      entityId: canvasId,
      entityVersion: 1,
      operation: "canvas.update",
    },
  });
const context = () => ({ params: Promise.resolve({ canvasId }) });
const url = "http://localhost/api/v1/canvases/x/thumbnail";
async function send() {
  const { sequence } = await prisma.canvasEvent.findFirstOrThrow({
    where: { canvasId },
    orderBy: { sequence: "desc" },
  });
  const response = await POST(
    new NextRequest(url, {
      method: "POST",
      body: JSON.stringify({
        thumbnail: "data:image/png;base64,cG5n",
        expectedRevision: sequence.toString(),
      }),
    }),
    context(),
  );
  expect(await response.json()).toMatchObject({ queued: true });
}
async function remove() {
  const response = await DELETE(new NextRequest(url), context());
  expect(response.status).toBe(200);
}
const purge = () => prisma.$transaction((tx) => purgeCanvas(tx, canvasId));

/** Runs the waiting jobs that concern this canvas's preview, as a worker does. */
async function work(type: "thumbnail.store" | "thumbnail.delete") {
  const jobs = await prisma.outboxJob.findMany({
    where: { type, status: "PENDING", dedupeKey: { contains: canvasId } },
  });
  const handler =
    type === "thumbnail.store"
      ? createThumbnailStoreHandler(prisma)
      : createThumbnailDeleteHandler(prisma);
  for (const job of jobs) {
    await handler(job);
    await prisma.outboxJob.update({
      where: { id: job.id },
      data: { status: "COMPLETED", completedAt: new Date() },
    });
  }
}
const files = async () =>
  (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.parentPath.includes(canvasId))
    .map((entry) => entry.name);
const shown = async () => {
  const canvas = await prisma.canvas.findUniqueOrThrow({
    where: { id: canvasId },
  });
  return canvas.thumbnailKey && basename(canvas.thumbnailKey);
};
/** The file is written, then its worker is gone. */
async function stoppedAfterWriting() {
  storage.written = () => Promise.reject(new Error("stopped"));
  await expect(work("thumbnail.store")).rejects.toThrow("stopped");
  expect(await files()).toHaveLength(1);
}

it.each([
  ["the canvas is deleted", purge],
  ["the preview is removed", remove],
])("deletes a file being written while %s", async (_name, happen) => {
  await send();
  storage.written = happen;
  await work("thumbnail.store");
  expect(await files()).toHaveLength(1);
  await work("thumbnail.delete");
  expect(await files()).toEqual([]);
});

it("does not install a preview that was removed while it was written", async () => {
  await send();
  storage.written = remove;
  await work("thumbnail.store");
  expect(await shown()).toBeNull();
});

it.each([
  ["the canvas is edited", edit],
  ["the canvas is deleted", purge],
  ["the preview is removed", remove],
  [
    "the candidate is swept",
    async () => {
      await prisma.canvasThumbnailCandidate.updateMany({
        where: { canvasId },
        data: { createdAt: new Date(Date.now() - 2 * 3_600_000) },
      });
      await createMaintenanceRetentionHandler(prisma)({
        id: randomBytes(6).toString("hex"),
        type: "retention.maintenance",
        payload: {},
      } as never);
    },
  ],
])(
  "deletes the file a stopped worker left when %s before the retry",
  async (_name, happen) => {
    await send();
    await stoppedAfterWriting();
    await happen();
    await work("thumbnail.store");
    await work("thumbnail.delete");
    expect(await files()).toEqual([]);
  },
);

it("shows a preview that is removed and sent again without an edit", async () => {
  await send();
  await work("thumbnail.store");
  const first = await shown();
  await remove();
  await send();
  await work("thumbnail.store");
  const second = await shown();
  expect(second).not.toBeNull();
  expect(second).not.toBe(first);
  // The deletion of the first one comes late and only takes its own file.
  await work("thumbnail.delete");
  expect(await files()).toEqual([second]);
});
