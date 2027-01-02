/**
 * An upload holds its person's quota row when its new file asks for the
 * canvas. What locks canvases and then changes quota waits for that row first,
 * so the two never wait for each other.
 */
import { randomBytes } from "crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ user: { id: "", email: "" } }));
vi.mock("@/lib/cache/redis-client", () => ({ getRedisClient: () => null }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => session) }));

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { DELETE as deleteAccount } from "@/app/api/v1/users/account/route";
import { POST as createItem } from "@/app/api/v1/canvas-items/route";
import { hashPassword } from "@/lib/auth/password";
import { duplicateCanvas } from "@/lib/canvas/duplicate-canvas";
import { chargeUploadQuota } from "@/lib/uploads/lifecycle";
import { releaseUnusedPictures } from "@/lib/uploads/unused-pictures";

afterAll(async () => {
  await prisma.$disconnect();
});

const hex = () => randomBytes(8).toString("hex");

async function seed() {
  const user = await prisma.user.create({
    data: { email: `order-${hex()}@example.com` },
  });
  session.user = { id: user.id, email: user.email };
  await prisma.account.create({
    data: {
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: await hashPassword("correct horse battery"),
    },
  });
  const canvas = () =>
    prisma.canvas.create({ data: { name: "C", userId: user.id } });
  const file = (canvasId: string) => ({
    userId: user.id,
    canvasId,
    storageKey: `k/${hex()}`,
    storageMode: "local",
    filename: "a.png",
    mimeType: "image/png",
    size: 7,
  });
  const target = await canvas();
  const other = await canvas();
  await prisma.uploadQuota.create({
    data: { userId: user.id, assetCount: 2, totalBytes: 14n },
  });
  const stored = (canvasId: string) =>
    prisma.uploadAsset.create({
      data: {
        ...file(canvasId),
        status: "ACTIVE",
        createdAt: new Date(Date.now() - 40 * 86_400_000),
      },
    });
  await stored(target.id);
  const elsewhere = await stored(other.id);
  return { user, target, file, elsewhere };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

const request = (method: string, body: object) =>
  new NextRequest("http://localhost/x", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("an upload at the same moment as", () => {
  it.each<[string, (seeded: Seeded) => Promise<unknown>]>([
    [
      "the sweep of unused pictures",
      () =>
        releaseUnusedPictures(prisma, {
          uploadedBefore: new Date(Date.now() - 30 * 86_400_000),
          deadlineAt: Date.now() + 30_000,
        }),
    ],
    [
      "a duplicate of the canvas",
      ({ user, target }) =>
        duplicateCanvas(prisma, { userId: user.id, canvasId: target.id }),
    ],
    [
      "a picture pasted from another canvas",
      ({ target, elsewhere }) =>
        createItem(
          request("POST", {
            canvasId: target.id,
            type: "IMAGE",
            positionX: 0,
            positionY: 0,
            width: 200,
            height: 100,
            content: {
              url: `/api/v1/uploads/${elsewhere.id}`,
              filename: "a.png",
            },
          }),
        ),
    ],
    [
      "the removal of the account",
      () =>
        deleteAccount(
          request("DELETE", {
            password: "correct horse battery",
            confirmation: "DELETE",
          }),
        ),
    ],
  ])("%s is stored", async (_name, work) => {
    const seeded = await seed();
    let working: Promise<unknown> = Promise.resolve();
    const stored = await prisma.$transaction(
      async (tx) => {
        await chargeUploadQuota(tx, {
          userId: seeded.user.id,
          size: 7,
          maxFiles: 500,
          maxBytes: 1000,
        });
        working = work(seeded);
        working.catch(() => undefined);
        await expect
          .poll(
            () => prisma.$queryRaw`
              SELECT 1 AS "x" FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
                AND query LIKE '%"UploadQuota"%'`,
            { timeout: 10_000, interval: 20 },
          )
          .toHaveLength(1);
        return tx.uploadAsset.create({ data: seeded.file(seeded.target.id) });
      },
      { timeout: 30_000 },
    );
    expect(stored.status).toBe("PENDING");
    const result = await working;
    if (result instanceof Response) expect(result.ok).toBe(true);
  });
});
