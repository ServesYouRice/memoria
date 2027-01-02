import { z } from "zod";
import type {
  CanvasThumbnailCandidate,
  Prisma,
  PrismaClient,
} from "@/generated/prisma/client";
import { nanoid } from "nanoid";
import type { OutboxHandler } from "@/lib/outbox/types";
import { enqueueOutboxJob, enqueueOutboxJobs } from "@/lib/outbox/enqueue";
import { lockCanvasForMutation } from "@/lib/canvas/mutation-lock";
import {
  deletePrivateUploadObject,
  writePrivateUploadObject,
} from "@/lib/uploads/private-storage";

const candidateSchema = z.object({ candidateId: z.string().cuid() }).strict();
const deleteSchema = z
  .object({ storageKey: z.string().min(1).max(1024) })
  .strict();

/**
 * Queue deletion of a stored thumbnail object. The job carries only the
 * storage key, so it still runs after the canvas row is gone; call it in the
 * transaction that drops the reference (thumbnail reset, canvas or account
 * deletion). An earlier deletion of that key must not swallow this one.
 */
export function enqueueThumbnailDeletion(
  tx: Prisma.TransactionClient,
  storageKey: string,
) {
  return enqueueOutboxJob(tx, thumbnailDeletion(storageKey));
}

const thumbnailDeletion = (storageKey: string) => ({
  type: "thumbnail.delete",
  payload: { storageKey },
  dedupeKey: `thumbnail.delete:${storageKey}:${nanoid()}`,
});

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/webp": "webp",
};

/**
 * Where a candidate is stored. Its id makes the key its own: once the
 * candidate is gone nothing is stored there again, so a deletion can never hit
 * a file that comes back. Keys from before have no id.
 */
function candidateKey(
  candidate: Pick<
    CanvasThumbnailCandidate,
    "id" | "canvasId" | "revision" | "mimeType"
  >,
) {
  const extension = EXTENSIONS[candidate.mimeType] ?? "jpg";
  return `thumbnails/${candidate.canvasId}/${candidate.revision}-${candidate.id}.${extension}`;
}

/**
 * Removes candidates that will not be installed. A worker that was stopped may
 * have stored their files already, so those are queued for deletion.
 */
export async function dropThumbnailCandidates(
  tx: Prisma.TransactionClient,
  where: Prisma.CanvasThumbnailCandidateWhereInput,
  take?: number,
): Promise<number> {
  const candidates = await tx.canvasThumbnailCandidate.findMany({
    where,
    select: { id: true, canvasId: true, revision: true, mimeType: true },
    orderBy: { createdAt: "asc" },
    take,
  });
  if (candidates.length === 0) return 0;
  await tx.canvasThumbnailCandidate.deleteMany({
    where: { id: { in: candidates.map(({ id }) => id) } },
  });
  await enqueueOutboxJobs(
    tx,
    candidates.map((candidate) => thumbnailDeletion(candidateKey(candidate))),
  );
  return candidates.length;
}

export function createThumbnailStoreHandler(
  prisma: PrismaClient,
): OutboxHandler {
  return async (job, context) => {
    const { candidateId } = candidateSchema.parse(job.payload);
    const candidate = await prisma.canvasThumbnailCandidate.findUnique({
      where: { id: candidateId },
    });
    if (!candidate) return;
    const revisionRows = await prisma.$queryRaw<Array<{ revision: bigint }>>`
      SELECT COALESCE(MAX("sequence"), 0) AS revision FROM "CanvasEvent" WHERE "canvasId" = ${candidate.canvasId}
    `;
    if ((revisionRows[0]?.revision ?? 0n) !== candidate.revision) {
      await prisma.$transaction((tx) =>
        dropThumbnailCandidates(tx, { id: candidate.id }),
      );
      return;
    }
    const storageKey = candidateKey(candidate);
    const storageMode = process.env.UPLOAD_STORAGE || "local";
    await writePrivateUploadObject(
      storageMode,
      storageKey,
      candidate.bytes,
      candidate.mimeType,
      context?.signal,
    );
    // Every follow-up deletion is queued in the transaction that deletes the
    // candidate: once the candidate is gone a retry of this job does nothing,
    // so cleanup must already be durable by then.
    await prisma.$transaction(async (tx) => {
      // Mutations take this lock before writing events, so no event can land
      // between the revision check below and the write.
      await lockCanvasForMutation(tx, candidate.canvasId);
      const { count: arrived } = await tx.canvasThumbnailCandidate.deleteMany({
        where: { id: candidate.id },
      });
      const currentRows = await tx.$queryRaw<Array<{ revision: bigint }>>`
        SELECT COALESCE(MAX("sequence"), 0) AS revision FROM "CanvasEvent" WHERE "canvasId" = ${candidate.canvasId}
      `;
      const current = await tx.canvas.findUnique({
        where: { id: candidate.canvasId },
        select: { thumbnailKey: true, updatedAt: true },
      });
      // Never replace a newer installed thumbnail.
      const updated =
        // Without its candidate the canvas is gone or its preview was removed.
        arrived > 0 && (currentRows[0]?.revision ?? 0n) === candidate.revision
          ? await tx.canvas.updateMany({
              where: {
                id: candidate.canvasId,
                // A canvas with no preview takes any current one, including
                // revision 0: canvases seeded without change history
                // (IMP-083) never reach a higher revision until edited.
                OR: [
                  { thumbnailRevision: { lt: candidate.revision } },
                  { thumbnailKey: null },
                ],
              },
              data: {
                thumbnailKey: storageKey,
                thumbnailRevision: candidate.revision,
                // A new preview is not an edit of the canvas.
                updatedAt: current?.updatedAt,
              },
            })
          : { count: 0 };
      if (updated.count === 0) {
        // Not installed: the object written above is not referenced by the canvas.
        if (current?.thumbnailKey !== storageKey) {
          await enqueueThumbnailDeletion(tx, storageKey);
        }
        return;
      }
      if (current?.thumbnailKey && current.thumbnailKey !== storageKey) {
        await enqueueThumbnailDeletion(tx, current.thumbnailKey);
      }
    });
  };
}

const THUMBNAIL_KEY = /^thumbnails\/([^/]+)\//;

export function createThumbnailDeleteHandler(
  prisma: PrismaClient,
): OutboxHandler {
  return async (job, context) => {
    const { storageKey } = deleteSchema.parse(job.payload);
    const [, canvasId] = THUMBNAIL_KEY.exec(storageKey) ?? [];
    if (canvasId) {
      const inUse = await prisma.canvas.findFirst({
        where: { id: canvasId, thumbnailKey: storageKey },
        select: { id: true },
      });
      if (inUse) return;
    }
    await deletePrivateUploadObject(
      process.env.UPLOAD_STORAGE || "local",
      storageKey,
      context?.signal,
    );
  };
}
