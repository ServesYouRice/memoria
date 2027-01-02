import { z } from "zod";
import {
  UploadAssetStatus,
  type Prisma,
  type PrismaClient,
  type UploadAsset,
} from "@/generated/prisma/client";
import { newItemId } from "@/lib/canvas-formats/import-canvas";
import { enqueueOutboxJob } from "@/lib/outbox/enqueue";
import type { OutboxHandler } from "@/lib/outbox/types";
import { LAUNCH_LIMITS } from "@/lib/policy/launch-limits";
import {
  UploadNotPendingError,
  activateUploadAsset,
  chargeUploadQuota,
  compensateWrittenUpload,
  failUploadReservation,
} from "./lifecycle";
import {
  readPrivateUploadObject,
  writePrivateUploadObject,
} from "./private-storage";

/**
 * IMP-098 — copies a stored file into the PENDING upload that
 * `reserveUploadCopy` made for it, then makes that upload ACTIVE. Safe to run twice: a
 * target that is no longer PENDING is done (or gone), and writing the same
 * bytes to the same key again changes nothing.
 */
export const UPLOAD_COPY_JOB = "upload.copy";
export const UPLOAD_COPY_TIMEOUT_MS = 60_000;

const payloadSchema = z
  .object({
    sourceAssetId: z.string().min(1),
    targetAssetId: z.string().min(1),
  })
  .strict();

/** A fresh key beside the original, keeping its extension. */
function copyStorageKey(userId: string, sourceKey: string) {
  const owner = userId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || "user";
  const extension = /\.[a-z0-9]{1,8}$/i.exec(sourceKey)?.[0] ?? "";
  return `uploads/${owner}/copy-${Date.now()}-${newItemId()}${extension}`;
}

/**
 * Gives a canvas its own upload of a file, charged to `userId`, and queues the
 * job that copies the stored bytes. Returns the new upload's id; it opens once
 * the job has run.
 */
export async function reserveUploadCopy(
  tx: Prisma.TransactionClient,
  source: UploadAsset,
  target: { userId: string; canvasId: string },
) {
  await chargeUploadQuota(tx, {
    userId: target.userId,
    size: source.size,
    maxFiles: LAUNCH_LIMITS.uploadsPerUser,
    maxBytes: LAUNCH_LIMITS.uploadBytesPerUser,
  });
  const copy = await tx.uploadAsset.create({
    data: {
      ...target,
      storageKey: copyStorageKey(target.userId, source.storageKey),
      storageMode: source.storageMode,
      filename: source.filename,
      mimeType: source.mimeType,
      size: source.size,
      status: UploadAssetStatus.PENDING,
    },
    select: { id: true },
  });
  await enqueueOutboxJob(tx, {
    type: UPLOAD_COPY_JOB,
    payload: { sourceAssetId: source.id, targetAssetId: copy.id },
    dedupeKey: `${UPLOAD_COPY_JOB}:${copy.id}`,
    maxAttempts: 5,
  });
  return copy.id;
}

async function readAll(stream: ReadableStream<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export function createUploadCopyHandler(
  prisma: PrismaClient,
  storage = { read: readPrivateUploadObject, write: writePrivateUploadObject },
): OutboxHandler {
  return async (job, context) => {
    const { sourceAssetId, targetAssetId } = payloadSchema.parse(job.payload);
    const target = await prisma.uploadAsset.findUnique({
      where: { id: targetAssetId },
    });
    if (!target || target.status !== UploadAssetStatus.PENDING) return;
    const source = await prisma.uploadAsset.findUnique({
      where: { id: sourceAssetId },
    });
    if (!source || source.status !== UploadAssetStatus.ACTIVE) {
      // The original went away first: give the storage back.
      await failUploadReservation(prisma, target.id, "copy_source_missing");
      return;
    }
    const object = await storage.read(
      source.storageMode,
      source.storageKey,
      context?.signal,
    );
    const bytes = await readAll(object.body);
    await storage.write(
      target.storageMode,
      target.storageKey,
      bytes,
      target.mimeType,
      context?.signal,
    );
    try {
      await activateUploadAsset(prisma, target.id);
    } catch (error) {
      if (!(error instanceof UploadNotPendingError)) throw error;
      // The copy was deleted while the file was written: remove the file.
      await compensateWrittenUpload(prisma, {
        assetId: target.id,
        userId: target.userId,
        storageMode: target.storageMode,
        storageKey: target.storageKey,
        size: target.size,
        reason: "copy_target_gone",
      });
    }
  };
}
