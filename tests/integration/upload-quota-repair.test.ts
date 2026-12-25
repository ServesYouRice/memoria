import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { OutboxJob, Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { enqueueOutboxJob } from "@/lib/outbox/enqueue";
import { createMaintenanceRetentionHandler } from "@/lib/retention/outbox-handler";
import {
  activateUploadAsset,
  enqueueUploadDeletion,
  reserveUploadAsset,
} from "@/lib/uploads/lifecycle";
import { createUploadDeleteHandler } from "@/lib/uploads/outbox-handler";
import {
  accountsWithUploads,
  recomputeUploadQuota,
} from "@/lib/uploads/recompute-quota";

const tag = randomBytes(6).toString("hex");
const HOUR = 3_600_000;
let userId: string;
let canvasId: string;

beforeAll(async () => {
  const user = await prisma.user.create({
    data: { email: `quota-${tag}@example.test` },
  });
  userId = user.id;
  canvasId = (
    await prisma.canvas.create({ data: { userId, name: "Quota repair" } })
  ).id;
});
beforeEach(async () => {
  await prisma.outboxJob.deleteMany();
  await prisma.uploadAsset.deleteMany({ where: { userId } });
  await prisma.uploadQuota.deleteMany({ where: { userId } });
});
afterAll(async () => {
  await prisma.user.delete({ where: { id: userId } });
  await prisma.$disconnect();
});

async function reserve(ageHours = 0, storageKey?: string) {
  const asset = await reserveUploadAsset(prisma, {
    userId,
    canvasId,
    storageKey:
      storageKey ?? `uploads/${userId}/${randomBytes(8).toString("hex")}`,
    storageMode: "local",
    filename: "a.png",
    mimeType: "image/png",
    size: 10,
    maxFiles: 100,
    maxBytes: 10_000,
  });
  if (ageHours) {
    await prisma.uploadAsset.update({
      where: { id: asset.id },
      data: { createdAt: new Date(Date.now() - ageHours * HOUR) },
    });
  }
  return asset;
}
const statusOf = async (id: string) =>
  (await prisma.uploadAsset.findUniqueOrThrow({ where: { id } })).status;
const quota = async () => {
  const row = await prisma.uploadQuota.findUnique({ where: { userId } });
  return row && [row.assetCount, Number(row.totalBytes)];
};
const sweep = () =>
  createMaintenanceRetentionHandler(prisma)({
    id: `job-${randomBytes(4).toString("hex")}`,
    type: "retention.maintenance",
  } as OutboxJob);

it("gives back the quota of an upload a crash left behind, once", async () => {
  const stale = await reserve(25);
  const running = await reserve(1);
  const finished = await reserve(25);
  await activateUploadAsset(prisma, finished.id);

  await sweep();
  await sweep();

  expect(await statusOf(stale.id)).toBe("FAILED");
  expect(await statusOf(running.id)).toBe("PENDING");
  expect(await statusOf(finished.id)).toBe("ACTIVE");
  expect(await quota()).toEqual([2, 20]);

  // Whatever the crash had written is deleted, without a second release.
  const jobs = await prisma.outboxJob.findMany({
    where: { type: "upload.delete" },
  });
  expect(jobs.map((job) => job.payload)).toEqual([
    expect.objectContaining({
      assetId: stale.id,
      storageKey: stale.storageKey,
    }),
  ]);
  await createUploadDeleteHandler(prisma)(jobs[0]!);
  expect(await statusOf(stale.id)).toBe("DELETED");
  expect(await quota()).toEqual([2, 20]);
});

it("leaves an old upload to the copy or capture job that may still run", async () => {
  const copy = await reserve(25);
  const capture = await reserve(25, `captures/${tag}/10-page.jpg`);
  const queue = (type: string, key: string, payload: Prisma.JsonObject) =>
    enqueueOutboxJob(prisma, { type, dedupeKey: key, payload });
  await queue("upload.copy", `upload.copy:${copy.id}`, {
    targetAssetId: copy.id,
  });
  await queue("link.capture", `link.capture:${tag}`, { captureId: tag });

  await sweep();
  expect(await statusOf(copy.id)).toBe("PENDING");
  expect(await statusOf(capture.id)).toBe("PENDING");

  // Given up on: now nobody else will finish them.
  await prisma.outboxJob.updateMany({ data: { status: "DEAD" } });
  await sweep();
  expect(await statusOf(copy.id)).toBe("FAILED");
  expect(await statusOf(capture.id)).toBe("FAILED");
  expect(await quota()).toEqual([0, 0]);
});

it("reports a drifted quota, and corrects it only when asked", async () => {
  await activateUploadAsset(prisma, (await reserve()).id);
  await reserve();
  const deleted = await reserve();
  await prisma.$transaction((tx) => enqueueUploadDeletion(tx, deleted.id));
  expect(
    await recomputeUploadQuota(prisma, userId, { apply: true }),
  ).toBeNull();

  await prisma.uploadQuota.update({
    where: { userId },
    data: { assetCount: 9, totalBytes: 90n },
  });
  const drift = {
    userId,
    stored: { assetCount: 9, totalBytes: 90n },
    actual: { assetCount: 2, totalBytes: 20n },
  };
  expect(await recomputeUploadQuota(prisma, userId, { apply: false })).toEqual(
    drift,
  );
  expect(await quota()).toEqual([9, 90]);
  expect(await recomputeUploadQuota(prisma, userId, { apply: true })).toEqual(
    drift,
  );
  expect(await quota()).toEqual([2, 20]);
  expect(
    await recomputeUploadQuota(prisma, userId, { apply: true }),
  ).toBeNull();
});

it("restores a missing quota row, and counts a file an old job still releases", async () => {
  await reserve();
  const old = await reserve();
  await prisma.uploadAsset.update({
    where: { id: old.id },
    data: { status: "DELETING" },
  });
  await enqueueOutboxJob(prisma, {
    type: "upload.delete",
    dedupeKey: `upload.delete:${old.id}`,
    payload: { assetId: old.id, userId, size: 10 },
  });
  await prisma.uploadQuota.delete({ where: { userId } });

  expect(await accountsWithUploads(prisma)).toContain(userId);
  await recomputeUploadQuota(prisma, userId, { apply: true });
  expect(await quota()).toEqual([2, 20]);
});

it("does not lose an upload that is charged at the same time", async () => {
  await reserve();
  await Promise.all([
    ...Array.from({ length: 8 }, () => reserve()),
    ...Array.from({ length: 8 }, () =>
      recomputeUploadQuota(prisma, userId, { apply: true }),
    ),
  ]);
  expect(await quota()).toEqual([9, 90]);
});
