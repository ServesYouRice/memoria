import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { enqueueAttemptFileDeletion } from "./attempt-files";

const ABANDONED_EXPORT_ERROR =
  "the work stopped before it was finished. Start a new export.";

/**
 * Marks exports FAILED when their build job has given up, and queues the
 * deletion of the files its attempts may have left. A worker killed on its
 * last attempt never reaches the handler's own failure path: the queue marks
 * the job DEAD, but the export stayed RUNNING, and a new request returned
 * that same export for ever. Without a user it closes everybody's. Needs a
 * transaction, so that no closed row misses its deletions.
 */
export async function failAbandonedAccountExports(
  tx: Prisma.TransactionClient,
  userId?: string,
): Promise<number> {
  const closed = await tx.$queryRaw<
    {
      id: string;
      userId: string;
      storageMode: string;
      jobId: string;
      attempts: number;
      maxAttempts: number;
    }[]
  >`
    UPDATE "AccountExport" AS export
    SET "status" = 'FAILED',
        "lastError" = ${ABANDONED_EXPORT_ERROR},
        "updatedAt" = NOW()
    FROM "OutboxJob" AS job
    WHERE (${userId ?? null}::text IS NULL OR export."userId" = ${userId ?? null})
      AND export."status" IN ('QUEUED', 'RUNNING')
      AND job."dedupeKey" = 'account-export.build:' || export."id"
      AND job."status" = 'DEAD'
    RETURNING export."id", export."userId", export."storageMode",
      job."id" AS "jobId", job."attempts", job."maxAttempts"
  `;
  for (const { jobId, attempts, maxAttempts, ...accountExport } of closed) {
    await enqueueAttemptFileDeletion(tx, {
      accountExport,
      job: { id: jobId, attempts, maxAttempts },
      reason: "closed",
    });
  }
  return closed.length;
}

/** The same in a transaction of its own. */
export function closeAbandonedAccountExports(
  prisma: PrismaClient,
  userId?: string,
) {
  return prisma.$transaction((tx) => failAbandonedAccountExports(tx, userId));
}
