/**
 * IMP-172 — whether version history is keeping up with a canvas.
 *
 * Automatic and manual versions fail for a canvas whose snapshot is larger
 * than `LAUNCH_LIMITS.versionSnapshotBytes`, which can happen well below the
 * item limit. This reads the time of the last saved version and a cheap size
 * estimate (no snapshot is built), so the editor can say when history has
 * stopped and why, apart from whether edits themselves are saved.
 *
 * @module lib/versions/coverage
 */

import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { LAUNCH_LIMITS } from "@/lib/policy/launch-limits";

export interface SnapshotCoverage {
  /** When the newest version (automatic or manual) was saved. */
  lastCapturedAt: string | null;
  /** Approximate size of a snapshot of the canvas now, in bytes. */
  estimatedBytes: number;
  limitBytes: number;
  /** New versions cannot be saved until the canvas is smaller. */
  tooLarge: boolean;
}

/** Bytes a snapshot adds around each item's content (ids, geometry, tags). */
const PER_ITEM_OVERHEAD_BYTES = 256;

export async function readSnapshotCoverage(
  db: PrismaClient | Prisma.TransactionClient,
  canvasId: string,
): Promise<SnapshotCoverage> {
  const [latest, sizes] = await Promise.all([
    db.canvasVersion.findFirst({
      where: { canvasId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { createdAt: true },
    }),
    db.$queryRaw<Array<{ items: bigint | null; document: bigint | null }>>`
      SELECT
        (SELECT SUM(octet_length("content"::text) + ${PER_ITEM_OVERHEAD_BYTES})
           FROM "CanvasItem"
           WHERE "canvasId" = ${canvasId} AND "deletedAt" IS NULL) AS "items",
        (SELECT octet_length("state") FROM "CanvasDocument"
           WHERE "canvasId" = ${canvasId}) AS "document"
    `,
  ]);
  const estimatedBytes = Math.max(
    Number(sizes[0]?.items ?? 0),
    Number(sizes[0]?.document ?? 0),
  );
  const limitBytes = LAUNCH_LIMITS.versionSnapshotBytes;
  return {
    lastCapturedAt: latest?.createdAt.toISOString() ?? null,
    estimatedBytes,
    limitBytes,
    tooLarge: estimatedBytes > limitBytes,
  };
}
