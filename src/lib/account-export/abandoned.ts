import type { Prisma, PrismaClient } from "@/generated/prisma/client";

const ABANDONED_EXPORT_ERROR =
  "the work stopped before it was finished. Start a new export.";

/**
 * Marks a user's exports FAILED when their build job has given up. A worker
 * killed on its last attempt never reaches the handler's own failure path:
 * the queue marks the job DEAD, but the export stayed RUNNING, and a new
 * request returned that same export for ever.
 */
export async function failAbandonedAccountExports(
  db: Prisma.TransactionClient | PrismaClient,
  userId: string,
): Promise<number> {
  return db.$executeRaw`
    UPDATE "AccountExport" AS export
    SET "status" = 'FAILED',
        "lastError" = ${ABANDONED_EXPORT_ERROR},
        "updatedAt" = NOW()
    FROM "OutboxJob" AS job
    WHERE export."userId" = ${userId}
      AND export."status" IN ('QUEUED', 'RUNNING')
      AND job."dedupeKey" = 'account-export.build:' || export."id"
      AND job."status" = 'DEAD'
  `;
}
