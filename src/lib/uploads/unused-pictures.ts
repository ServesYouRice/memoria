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
 * It works through one account at a time, in two phases:
 * 1. Without locks, everything that may name a picture is read once. Saved
 *    versions and checkpoints can be hundreds of megabytes, so the uploads each
 *    one names are noted on its row (`uploadIds`) and it is never read again.
 *    A sweep that runs out of time goes on from there.
 * 2. Under the locks, only rows written since phase 1 are read. An account
 *    with a snapshot saved in between waits for the next sweep.
 *
 * Safe against a card that starts to use the picture at the same moment:
 * every way to add a card to a canvas holds that canvas's lock until it
 * commits. Phase 2 has the locks of all canvases the picture can be on, so
 * such a card is either seen or comes after the deletion, like a paste of any
 * deleted picture.
 */

import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { createLogger } from "@/lib/logger";
import {
  enqueueUploadDeletion,
  lockUploadQuotas,
} from "@/lib/uploads/lifecycle";

const logger = createLogger("uploads/unused-pictures");

type Tx = Prisma.TransactionClient;

/** Pictures one sweep looks at; a random pick, so every one gets its turn. */
export const UNUSED_PICTURE_CANDIDATES = 500;
/** Pictures released under one hold of the locks. */
const RELEASE_BATCH = 20;
/** How long one account reads snapshots before the others get a turn. */
const ACCOUNT_TURN_MS = 1_500;
/** The longest one statement may take, in either phase. */
const STATEMENT_TIMEOUT_MS = 4_000;
const TRANSACTION_TIMEOUT_MS = 8_000;

/** An upload's address, or its bare id as a PDF card has it. */
const UPLOAD_NAME = '(?:/uploads/|"assetId": ")([A-Za-z0-9_-]+)';
/** Every word long enough to be an id. */
const ANY_ID = "([A-Za-z0-9_-]{20,})";

interface Reach {
  /** Everyone who can still open the pictures, or whose storage they use. */
  userIds: string[];
  /** The canvases they own or share: the only ones these can have been put on. */
  canvasIds: string[];
}

interface Snapshot {
  table: "CanvasVersion" | "WorkspaceCheckpoint";
  id: string;
}

interface SweepOptions {
  uploadedBefore: Date;
  deadlineAt: number;
  signal?: AbortSignal;
}

/** A transaction whose statements end at the sweep's deadline at the latest. */
function bounded<T>(
  prisma: PrismaClient,
  deadlineAt: number,
  work: (tx: Tx) => Promise<T>,
) {
  const left = Math.max(1, deadlineAt - Date.now());
  const timeout = String(Math.min(STATEMENT_TIMEOUT_MS, left));
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${timeout}, true)`;
      return work(tx);
    },
    {
      maxWait: 5_000,
      timeout: Math.min(TRANSACTION_TIMEOUT_MS, left + 1_000),
    },
  );
}

async function reachOf(tx: Tx, pictureIds: string[]): Promise<Reach> {
  const uploads = await tx.uploadAsset.findMany({
    where: { id: { in: pictureIds } },
    select: { userId: true, canvasId: true },
  });
  const homes = await tx.canvas.findMany({
    where: { id: { in: [...new Set(uploads.map((row) => row.canvasId))] } },
    select: { userId: true, shares: { select: { recipientId: true } } },
  });
  const userIds = [
    ...new Set(
      [
        ...uploads.map((upload) => upload.userId),
        ...homes.flatMap((canvas) => [
          canvas.userId,
          ...canvas.shares.map((share) => share.recipientId),
        ]),
      ].filter((id): id is string => Boolean(id)),
    ),
  ];
  const canvases = await tx.canvas.findMany({
    where: {
      OR: [
        { userId: { in: userIds } },
        { shares: { some: { recipientId: { in: userIds } } } },
      ],
    },
    select: { id: true },
  });
  return { userIds, canvasIds: canvases.map((row) => row.id) };
}

/** The saved versions and checkpoints within reach that were never read. */
function unreadSnapshots(tx: Tx, reach: Reach) {
  return tx.$queryRaw<Snapshot[]>`
    SELECT 'CanvasVersion' AS "table", "id" FROM "CanvasVersion"
    WHERE "canvasId" = ANY(${reach.canvasIds}::text[]) AND "uploadIds" IS NULL
    UNION ALL
    SELECT 'WorkspaceCheckpoint', "id" FROM "WorkspaceCheckpoint"
    WHERE "userId" = ANY(${reach.userIds}::text[]) AND "uploadIds" IS NULL
  `;
}

/** Notes on a snapshot's row which uploads it names. */
function readSnapshot(tx: Tx, { table, id }: Snapshot) {
  const source = Prisma.raw(`"${table}"`);
  return tx.$executeRaw`
    UPDATE ${source} SET "uploadIds" = ARRAY(
      SELECT upload."id" FROM "UploadAsset" upload
      WHERE upload."id" IN (
        SELECT named[1]
        FROM regexp_matches(${source}."snapshot"::text, ${UPLOAD_NAME}, 'g') AS named
      )
    )
    WHERE "id" = ${id} AND "uploadIds" IS NULL
  `;
}

/**
 * Which of the pictures something still names: cards of any type (live, in
 * Trash or archived, and the placements that show them), templates, saved
 * versions, agent checkpoints and open suggestions, changes that can still be
 * undone, and jobs that have yet to read the file. Every row is read once,
 * however many pictures are asked about.
 *
 * With `since` (see `currentXid`) only rows written after it count. Their
 * transaction number is compared, not a clock, so none is missed.
 */
async function picturesNamed(
  tx: Tx,
  pictureIds: string[],
  reach: Reach,
  since?: string,
) {
  const writtenSince = (row: string) =>
    since === undefined
      ? Prisma.empty
      : Prisma.sql`AND age(${Prisma.raw(row)}."xmin") <= age(${since}::text::xid)`;
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT DISTINCT used."id" FROM (
      SELECT named[1] AS "id" FROM "CanvasItem" item,
        regexp_matches(item."content"::text, ${UPLOAD_NAME}, 'g') AS named
      WHERE item."canvasId" = ANY(${reach.canvasIds}::text[])
        ${writtenSince("item")}
      UNION ALL
      SELECT named[1] FROM "OutboxJob" job,
        regexp_matches(job."payload"::text, ${ANY_ID}, 'g') AS named
      WHERE job."status" IN ('PENDING', 'RUNNING') ${writtenSince("job")}
      UNION ALL
      SELECT named[1] FROM "Suggestion" suggestion,
        regexp_matches(suggestion."payload"::text, ${ANY_ID}, 'g') AS named
      WHERE suggestion."userId" = ANY(${reach.userIds}::text[])
        AND suggestion."status" IN ('OPEN', 'APPROVED', 'EXECUTING')
        ${writtenSince("suggestion")}
      UNION ALL
      SELECT named[1] FROM "ChangeSet" changes
      JOIN "ChangeRecord" record ON record."changeSetId" = changes."id",
        regexp_matches(record."before"::text, ${UPLOAD_NAME}, 'g') AS named
      WHERE changes."userId" = ANY(${reach.userIds}::text[])
        AND record."reversible" AND record."revertedAt" IS NULL
        -- Undo changes a card that is there; it never brings one back that
        -- left Trash.
        AND EXISTS (
          SELECT 1 FROM "CanvasItem" item WHERE item."id" = record."targetId"
        )
        ${writtenSince("record")}
      UNION ALL
      SELECT unnest(version."uploadIds") FROM "CanvasVersion" version
      WHERE version."canvasId" = ANY(${reach.canvasIds}::text[])
        ${writtenSince("version")}
      UNION ALL
      SELECT unnest(checkpoint."uploadIds") FROM "WorkspaceCheckpoint" checkpoint
      WHERE checkpoint."userId" = ANY(${reach.userIds}::text[])
        ${writtenSince("checkpoint")}
    ) used
    WHERE used."id" = ANY(${pictureIds}::text[])
  `;
  return new Set(rows.map((row) => row.id));
}

/** Every transaction numbered below this has ended, and its rows are visible. */
async function currentXid(tx: Tx) {
  const [row] = await tx.$queryRaw<[{ xid: string }]>`
    SELECT pg_snapshot_xmin(pg_current_snapshot())::xid::text AS "xid"
  `;
  return row.xid;
}

/** Phase 2 for a few pictures nothing named at `since`; returns how many went. */
function releasePictures(
  prisma: PrismaClient,
  deadlineAt: number,
  pictureIds: string[],
  reach: Reach,
  since: string,
) {
  return bounded(prisma, deadlineAt, async (tx) => {
    // Quota before canvas, as an upload takes them.
    const owners = await tx.uploadAsset.findMany({
      where: { id: { in: pictureIds } },
      select: { userId: true },
      distinct: ["userId"],
    });
    await lockUploadQuotas(
      tx,
      owners.map((row) => row.userId),
    );
    // A canvas someone is writing to right now is not waited for.
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Canvas" WHERE "id" = ANY(${reach.canvasIds}::text[])
      ORDER BY "id" FOR UPDATE SKIP LOCKED
    `;
    if (locked.length !== reach.canvasIds.length) return 0;
    const now = await reachOf(tx, pictureIds);
    if (
      now.userIds.some((id) => !reach.userIds.includes(id)) ||
      now.canvasIds.some((id) => !reach.canvasIds.includes(id)) ||
      (await unreadSnapshots(tx, reach)).length > 0
    ) {
      return 0;
    }
    const pictures = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "UploadAsset"
      WHERE "id" = ANY(${pictureIds}::text[]) AND "status" = 'ACTIVE'
      ORDER BY "id" FOR UPDATE SKIP LOCKED
    `;
    const ids = pictures.map((row) => row.id);
    const named = await picturesNamed(tx, ids, reach, since);
    const unused = ids.filter((id) => !named.has(id));
    for (const id of unused) await enqueueUploadDeletion(tx, id);
    return unused.length;
  });
}

/**
 * One turn of an account: reads its snapshots until its time is up, and once
 * none is left releases what nothing names. Returns whether it is done.
 */
async function sweepAccount(
  prisma: PrismaClient,
  pictureIds: string[],
  progress: { released: number; snapshotsRead: number },
  { deadlineAt, signal }: SweepOptions,
) {
  const timeIsUp = (at: number) => signal?.aborted || Date.now() >= at;
  const turnEndsAt = Math.min(deadlineAt, Date.now() + ACCOUNT_TURN_MS);
  const { reach, unread } = await bounded(prisma, deadlineAt, async (tx) => {
    const reach = await reachOf(tx, pictureIds);
    return { reach, unread: await unreadSnapshots(tx, reach) };
  });
  for (const snapshot of unread) {
    if (timeIsUp(turnEndsAt)) return false;
    // One at a time: each is kept, however soon the sweep has to stop.
    progress.snapshotsRead += await bounded(prisma, deadlineAt, (tx) =>
      readSnapshot(tx, snapshot),
    );
  }
  if (timeIsUp(deadlineAt)) return false;
  const { since, named } = await bounded(prisma, deadlineAt, async (tx) => ({
    since: await currentXid(tx),
    named: await picturesNamed(tx, pictureIds, reach),
  }));
  const unused = pictureIds.filter((id) => !named.has(id));
  for (let start = 0; start < unused.length; start += RELEASE_BATCH) {
    if (timeIsUp(deadlineAt)) return false;
    progress.released += await releasePictures(
      prisma,
      deadlineAt,
      unused.slice(start, start + RELEASE_BATCH),
      reach,
      since,
    );
  }
  return true;
}

/**
 * One step of the daily trash sweep. Safe to run twice: a released picture is
 * no longer ACTIVE. Never throws, so the steps after it always run. `more`
 * says whether another run soon could get further.
 */
export async function releaseUnusedPictures(
  prisma: PrismaClient,
  options: SweepOptions,
) {
  const progress = { released: 0, snapshotsRead: 0 };
  // Only progress earns a follow-up run today: pictures a version keeps would
  // be looked at over and over. Each snapshot is read once, so that ends too.
  const result = (more: boolean) => ({
    ...progress,
    more: more && progress.released + progress.snapshotsRead > 0,
  });
  const stopped = () =>
    options.signal?.aborted || Date.now() >= options.deadlineAt;
  if (stopped()) return result(false);

  let candidates: Array<{ id: string; ownerId: string }>;
  try {
    // Page pictures (sourceItemId) have their own sweep.
    candidates = await bounded(
      prisma,
      options.deadlineAt,
      (tx) => tx.$queryRaw`
        SELECT picture."id", canvas."userId" AS "ownerId"
        FROM "UploadAsset" picture
        JOIN "Canvas" canvas ON canvas."id" = picture."canvasId"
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
      `,
    );
  } catch (error) {
    logger.warn({ error }, "Unused picture sweep put off");
    return result(false);
  }
  const byOwner = new Map<string, string[]>();
  for (const { id, ownerId } of candidates) {
    byOwner.set(ownerId, [...(byOwner.get(ownerId) ?? []), id]);
  }

  // Accounts take turns, so one with a long history holds up nobody else.
  const waiting = [...byOwner];
  for (let next = waiting.shift(); next; next = waiting.shift()) {
    if (stopped()) return result(true);
    const [ownerId, pictureIds] = next;
    try {
      const done = await sweepAccount(prisma, pictureIds, progress, options);
      if (!done) waiting.push(next);
    } catch (error) {
      logger.warn({ ownerId, error }, "Unused picture check put off");
    }
  }
  return result(candidates.length === UNUSED_PICTURE_CANDIDATES);
}
