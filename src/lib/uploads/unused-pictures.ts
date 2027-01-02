/**
 * Giving back the storage of pictures nobody shows any more.
 *
 * A picture is uploaded first and then named by a card. Deleting the card
 * keeps the file: the card can come back from Trash, and saved versions and
 * undo can bring it back later. So the daily trash sweep looks at pictures
 * uploaded before the Trash window that no image card names, and deletes one
 * only when nothing else that could show it again names it either. Anything
 * unclear (a busy canvas, a query that failed) keeps the picture; the next
 * sweep looks again.
 *
 * Safe against a card that starts to use the picture at the same moment:
 * every way to add a card to a canvas holds that canvas's lock until it
 * commits. The sweep takes the locks of all canvases the picture can be on
 * and then looks once more, so such a card is either seen or comes after the
 * deletion, like a paste of any deleted picture.
 */

import { type Prisma, type PrismaClient } from "@/generated/prisma/client";
import { createLogger } from "@/lib/logger";
import { enqueueUploadDeletion } from "@/lib/uploads/lifecycle";

const logger = createLogger("uploads/unused-pictures");

type Db = Prisma.TransactionClient | PrismaClient;

/** Pictures one sweep looks at; a random pick, so every one gets its turn. */
export const UNUSED_PICTURE_CANDIDATES = 500;
/** Pictures of one canvas checked together. */
const GROUP_SIZE = 50;
const TRANSACTION_TIMEOUT_MS = 10_000;

interface Reach {
  /** Everyone who can still open the picture, or whose storage it uses. */
  userIds: string[];
  /** The canvases they own or share: the only ones it can have been put on. */
  canvasIds: string[];
}

async function reachOf(db: Db, canvasId: string, pictureIds: string[]) {
  const [canvas, uploads] = await Promise.all([
    db.canvas.findUnique({
      where: { id: canvasId },
      select: { userId: true, shares: { select: { recipientId: true } } },
    }),
    db.uploadAsset.findMany({
      where: { id: { in: pictureIds } },
      select: { userId: true },
    }),
  ]);
  if (!canvas) return null;
  const userIds = [
    ...new Set(
      [
        canvas.userId,
        ...canvas.shares.map((share) => share.recipientId),
        ...uploads.map((upload) => upload.userId),
      ].filter((id): id is string => Boolean(id)),
    ),
  ];
  const canvases = await db.canvas.findMany({
    where: {
      OR: [
        { userId: { in: userIds } },
        { shares: { some: { recipientId: { in: userIds } } } },
      ],
    },
    select: { id: true },
  });
  return { userIds, canvasIds: canvases.map((row) => row.id) } satisfies Reach;
}

/**
 * Which of the pictures something still names. The id is looked for in the
 * whole stored text, so it does not matter which field holds it: cards of any
 * type (live, in Trash or archived, and the placements that show them),
 * templates, saved versions, agent checkpoints and open suggestions, changes
 * that can still be undone, and jobs that have yet to read the file.
 */
async function picturesInUse(db: Db, pictureIds: string[], reach: Reach) {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT picture."id" FROM unnest(${pictureIds}::text[]) AS picture("id")
    WHERE EXISTS (
        SELECT 1 FROM "CanvasItem" item
        WHERE (item."canvasId" = ANY(${reach.canvasIds}::text[]) OR item."type" = 'IMAGE')
          AND strpos(item."content"::text, picture."id") > 0
      )
      OR EXISTS (
        SELECT 1 FROM "OutboxJob" job
        WHERE job."status" IN ('PENDING', 'RUNNING')
          AND strpos(job."payload"::text, picture."id") > 0
      )
      OR EXISTS (
        SELECT 1 FROM "Suggestion" suggestion
        WHERE suggestion."userId" = ANY(${reach.userIds}::text[])
          AND suggestion."status" IN ('OPEN', 'APPROVED', 'EXECUTING')
          AND strpos(suggestion."payload"::text, picture."id") > 0
      )
      OR EXISTS (
        SELECT 1 FROM "ChangeRecord" record
        JOIN "ChangeSet" changes ON changes."id" = record."changeSetId"
        WHERE changes."userId" = ANY(${reach.userIds}::text[])
          AND record."reversible" AND record."revertedAt" IS NULL
          AND strpos(record."before"::text, picture."id") > 0
          -- Undo changes a card that is there; it never brings one back that
          -- left Trash.
          AND EXISTS (
            SELECT 1 FROM "CanvasItem" item WHERE item."id" = record."targetId"
          )
      )
      OR EXISTS (
        SELECT 1 FROM "WorkspaceCheckpoint" checkpoint
        WHERE checkpoint."userId" = ANY(${reach.userIds}::text[])
          AND strpos(checkpoint."snapshot"::text, picture."id") > 0
      )
      OR EXISTS (
        SELECT 1 FROM "CanvasVersion" version
        WHERE version."canvasId" = ANY(${reach.canvasIds}::text[])
          AND strpos(version."snapshot"::text, picture."id") > 0
      )
  `;
  return new Set(rows.map((row) => row.id));
}

/** Deletes those of one canvas's pictures that nothing names; returns how many. */
async function releaseGroup(
  prisma: PrismaClient,
  canvasId: string,
  pictureIds: string[],
) {
  // First without locks: most pictures found here are kept by a saved
  // version, and nobody should wait for that answer.
  const reach = await reachOf(prisma, canvasId, pictureIds);
  if (!reach) return 0;
  const used = await picturesInUse(prisma, pictureIds, reach);
  const unused = pictureIds.filter((id) => !used.has(id));
  if (unused.length === 0) return 0;

  return prisma.$transaction(
    async (tx) => {
      const now = await reachOf(tx, canvasId, unused);
      if (!now) return 0;
      // A canvas someone is writing to right now is not waited for.
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Canvas" WHERE "id" = ANY(${now.canvasIds}::text[])
        ORDER BY "id" FOR UPDATE SKIP LOCKED
      `;
      if (locked.length !== now.canvasIds.length) return 0;
      const pictures = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "UploadAsset"
        WHERE "id" = ANY(${unused}::text[]) AND "canvasId" = ${canvasId}
          AND "status" = 'ACTIVE'
        ORDER BY "id" FOR UPDATE SKIP LOCKED
      `;
      const ids = pictures.map((row) => row.id);
      if (ids.length === 0) return 0;
      const usedNow = await picturesInUse(tx, ids, now);
      let released = 0;
      for (const id of ids) {
        if (usedNow.has(id)) continue;
        await enqueueUploadDeletion(tx, id);
        released += 1;
      }
      return released;
    },
    { maxWait: 5_000, timeout: TRANSACTION_TIMEOUT_MS },
  );
}

/**
 * One step of the daily trash sweep. Safe to run twice: a released picture is
 * no longer ACTIVE. Returns whether another run soon could release more.
 */
export async function releaseUnusedPictures(
  prisma: PrismaClient,
  options: { uploadedBefore: Date; deadlineAt: number; signal?: AbortSignal },
) {
  // Page pictures (sourceItemId) have their own sweep.
  const candidates = await prisma.$queryRaw<
    Array<{ id: string; canvasId: string }>
  >`
    SELECT picture."id", picture."canvasId" FROM "UploadAsset" picture
    WHERE picture."status" = 'ACTIVE'
      AND picture."mimeType" LIKE 'image/%'
      AND picture."sourceItemId" IS NULL
      AND picture."createdAt" < ${options.uploadedBefore}
      AND NOT EXISTS (
        SELECT 1 FROM "CanvasItem" item
        WHERE item."type" = 'IMAGE'
          AND substring(item."content"->>'url' from '/uploads/([A-Za-z0-9_-]+)') = picture."id"
      )
    ORDER BY random()
    LIMIT ${UNUSED_PICTURE_CANDIDATES}
  `;
  const byCanvas = new Map<string, string[]>();
  for (const { id, canvasId } of candidates) {
    byCanvas.set(canvasId, [...(byCanvas.get(canvasId) ?? []), id]);
  }

  let released = 0;
  for (const [canvasId, ids] of byCanvas) {
    for (let start = 0; start < ids.length; start += GROUP_SIZE) {
      if (options.signal?.aborted || Date.now() >= options.deadlineAt) {
        // Only progress earns a follow-up run today: pictures a version
        // keeps would be looked at over and over.
        return released > 0;
      }
      try {
        released += await releaseGroup(
          prisma,
          canvasId,
          ids.slice(start, start + GROUP_SIZE),
        );
      } catch (error) {
        logger.warn({ canvasId, error }, "Unused picture check put off");
      }
    }
  }
  return released > 0 && candidates.length === UNUSED_PICTURE_CANDIDATES;
}
