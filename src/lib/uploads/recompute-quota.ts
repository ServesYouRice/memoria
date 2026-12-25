import type { PrismaClient } from "@/generated/prisma/client";

export interface UploadQuotaTotals {
  assetCount: number;
  totalBytes: bigint;
}

export interface UploadQuotaDrift {
  userId: string;
  stored: UploadQuotaTotals;
  actual: UploadQuotaTotals;
}

/**
 * Compares one account's stored upload quota with the files that are really
 * charged to it, and stores the real totals when `apply` is set. Returns the
 * difference, or null when both agree.
 *
 * The quota row is locked first. Every charge and release writes that row in
 * the transaction that changes the file, so a charge that got there first is
 * committed and counted here, and a later one waits and is added to the
 * totals stored here.
 */
export async function recomputeUploadQuota(
  prisma: PrismaClient,
  userId: string,
  options: { apply: boolean },
): Promise<UploadQuotaDrift | null> {
  return prisma.$transaction(async (tx) => {
    if (options.apply) {
      // A row to lock, also for an account that lost its own.
      await tx.$executeRaw`
        INSERT INTO "UploadQuota" ("userId", "assetCount", "totalBytes", "updatedAt")
        VALUES (${userId}, 0, 0, NOW()) ON CONFLICT ("userId") DO NOTHING
      `;
    }
    const [row] = await tx.$queryRaw<UploadQuotaTotals[]>`
      SELECT "assetCount", "totalBytes" FROM "UploadQuota"
      WHERE "userId" = ${userId} FOR UPDATE
    `;
    // A file being deleted is still charged only while an old delete job is
    // the one that gives its quota back (see jobReleasesQuota).
    const [actual] = await tx.$queryRaw<[UploadQuotaTotals]>`
      SELECT COUNT(*)::int AS "assetCount",
        COALESCE(SUM(asset."size"), 0)::bigint AS "totalBytes"
      FROM "UploadAsset" asset
      WHERE asset."userId" = ${userId} AND (
        asset."status" IN ('PENDING', 'ACTIVE', 'RECONCILING')
        OR (asset."status" = 'DELETING' AND EXISTS (
          SELECT 1 FROM "OutboxJob" job
          WHERE job."dedupeKey" = 'upload.delete:' || asset."id"
            AND job."payload"->>'quotaReleased' IS DISTINCT FROM 'true'
            AND job."payload"->>'quotaCharged' IS DISTINCT FROM 'false'
        ))
      )
    `;
    const stored = row ?? { assetCount: 0, totalBytes: 0n };
    if (
      stored.assetCount === actual.assetCount &&
      stored.totalBytes === actual.totalBytes
    ) {
      return null;
    }
    if (options.apply) {
      await tx.uploadQuota.update({ where: { userId }, data: actual });
    }
    return { userId, stored, actual };
  });
}

/** Accounts that have files or a stored quota, in id order. */
export async function accountsWithUploads(prisma: PrismaClient) {
  const rows = await prisma.$queryRaw<Array<{ userId: string }>>`
    SELECT "userId" FROM "UploadQuota"
    UNION SELECT "userId" FROM "UploadAsset"
    ORDER BY "userId"
  `;
  return rows.map((row) => row.userId);
}
