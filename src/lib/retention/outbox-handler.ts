import {
  Prisma,
  type OutboxJob,
  type PrismaClient,
} from "@/generated/prisma/client";
import { closeAbandonedAccountExports } from "@/lib/account-export/abandoned";
import { resumeFileDeletions } from "@/lib/outbox/file-deletion";
import { enqueueOutboxJob } from "@/lib/outbox/enqueue";
import { lockCanvasForMutation } from "@/lib/canvas/mutation-lock";
import { purgeCanvas } from "@/lib/canvas/purge-canvas";
import { pruneCompletedOutboxJobs } from "@/lib/outbox/repository";
import type { OutboxHandler, OutboxHandlerContext } from "@/lib/outbox/types";
import { dropThumbnailCandidates } from "@/lib/thumbnails/outbox-handler";
import { sweepOrphanPageCaptures } from "@/lib/services/page-capture";
import {
  LAUNCH_LIMITS,
  workspaceCheckpointRetention,
} from "@/lib/policy/launch-limits";
import { releasePdfUploadsOf } from "@/lib/pdf/pdf-items";
import { failStalePendingUploads } from "@/lib/uploads/lifecycle";
import { releaseUnusedPictures } from "@/lib/uploads/unused-pictures";

/** Rows one retention DELETE may remove; each runs as its own statement. */
export const RETENTION_BATCH_SIZE = 500;

/**
 * How long one retention run keeps deleting batches: a quarter of the
 * worker's default 30 s lease (half its default 15 s handler deadline), so a
 * run ends long before the lease could lapse. A run also stops a second
 * before the worker's own deadline when that is sooner.
 */
export const RETENTION_TIME_BUDGET_MS = 7_500;
const DEADLINE_MARGIN_MS = 1_000;

/**
 * Repeats one bounded delete step while it removes a full batch and the time
 * budget and abort signal allow; at least one batch runs unless the signal
 * has already aborted. Returns true when work may remain: the last batch was
 * full (or none ran) when the run stopped.
 */
export async function runBatchedRetention(
  step: () => Promise<number>,
  options: {
    batchSize?: number;
    deadlineAt: number;
    signal?: AbortSignal;
  },
) {
  const batchSize = options.batchSize ?? RETENTION_BATCH_SIZE;
  if (options.signal?.aborted) return true;
  for (;;) {
    const deleted = await step();
    if (deleted < batchSize) return false;
    if (options.signal?.aborted || Date.now() >= options.deadlineAt) {
      return true;
    }
  }
}

/**
 * COMPLETED outbox rows are kept this long, then pruned. A kept row is what
 * makes a repeated enqueue with the same dedupeKey a no-op, so the window
 * must outlast every date-scoped key: the longest is the weekly recap
 * (`recap.weekly-sweep:<week>`, `recap.weekly:<weekStart>:<user>`); daily
 * retention and version-history keys and bookmark refresh buckets are
 * shorter. Keys built from a unique id (event, email, export, upload,
 * thumbnail revision, continuation) are never enqueued again.
 */
export const COMPLETED_OUTBOX_RETENTION_DAYS = 14;

/**
 * Job types whose dedupeKey names a long-lived entity, so the COMPLETED row
 * must stay: `board.propose:<item>` and `link.enrich:<item>` would run again
 * for an item that was already handled, and `upload.note:<asset>` is read
 * back as the note's status and re-armed in place.
 */
export const OUTBOX_PRUNE_KEEP_TYPES = [
  "board.propose",
  "link.enrich",
  "upload.note",
] as const;

function retentionDeadline(context?: OutboxHandlerContext) {
  const budgetEnd = Date.now() + RETENTION_TIME_BUDGET_MS;
  if (!context) return budgetEnd;
  return Math.min(budgetEnd, context.deadlineAt.getTime() - DEADLINE_MARGIN_MS);
}

/**
 * The cron queues each retention type once per UTC day, so a run that stops
 * with work left queues one follow-up run of the same type (at most one per
 * run, keyed by this job's id).
 */
async function enqueueContinuation(prisma: PrismaClient, job: OutboxJob) {
  await enqueueOutboxJob(prisma, {
    type: job.type,
    payload: {},
    dedupeKey: `${job.type}:continuation:${job.id}`,
  });
}

export function createTrashRetentionHandler(
  prisma: PrismaClient,
): OutboxHandler {
  return async (job, context) => {
    const cutoff = new Date(
      Date.now() - LAUNCH_LIMITS.trashRetentionDays * 86_400_000,
    );
    const remains = await runBatchedRetention(
      () =>
        prisma.$transaction(async (tx) => {
          // Locked so a restore cannot slip in after a PDF's file is
          // released (IMP-113); rows being restored right now are skipped.
          const doomed = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "CanvasItem"
            WHERE "deletedAt" < ${cutoff}
              -- IMP-070: archived items wait in the trash until the user acts.
              AND "archivedAt" IS NULL
            ORDER BY "deletedAt" ASC
            LIMIT ${RETENTION_BATCH_SIZE}
            FOR UPDATE SKIP LOCKED
          `;
          if (doomed.length === 0) return 0;
          const ids = doomed.map((row) => row.id);
          await releasePdfUploadsOf(tx, ids);
          return tx.$executeRaw`
            DELETE FROM "CanvasItem" WHERE "id" IN (${Prisma.join(ids)})
          `;
        }),
      { deadlineAt: retentionDeadline(context), signal: context?.signal },
    );
    const canvasesRemain = await purgeTrashedCanvases(prisma, cutoff, {
      deadlineAt: retentionDeadline(context),
      signal: context?.signal,
    });
    // IMP-110: the page pictures and PDFs of the links just deleted. A purged
    // canvas's own files were already released with its uploads.
    const capturesRemain = await runBatchedRetention(
      () => sweepOrphanPageCaptures(prisma, RETENTION_BATCH_SIZE),
      { deadlineAt: retentionDeadline(context), signal: context?.signal },
    );
    // Pictures whose last card just went, or went earlier while a saved
    // version still showed it.
    const picturesRemain = await releaseUnusedPictures(prisma, {
      uploadedBefore: cutoff,
      deadlineAt: retentionDeadline(context),
      signal: context?.signal,
    });
    if (remains || canvasesRemain || capturesRemain || picturesRemain) {
      await enqueueContinuation(prisma, job);
    }
  };
}

/** Interrupted uploads one batch gives up on; each is its own transaction. */
export const STALE_UPLOAD_BATCH_SIZE = 50;

/** Canvases one trash sweep batch purges; each is its own transaction. */
export const CANVAS_PURGE_BATCH_SIZE = 20;

/**
 * Purges canvases that have been in Trash since before the cutoff (IMP-132).
 * Each canvas is re-checked under its row lock, so one restored meanwhile is
 * kept, and a purged one is gone: a second run finds nothing to do. Returns
 * whether work may remain.
 */
export async function purgeTrashedCanvases(
  prisma: PrismaClient,
  cutoff: Date,
  options: { deadlineAt: number; signal?: AbortSignal },
) {
  return runBatchedRetention(
    async () => {
      const doomed = await prisma.canvas.findMany({
        where: { deletedAt: { lt: cutoff } },
        orderBy: [{ deletedAt: "asc" }, { id: "asc" }],
        take: CANVAS_PURGE_BATCH_SIZE,
        select: { id: true },
      });
      for (const { id } of doomed) {
        await prisma.$transaction(async (tx) => {
          await lockCanvasForMutation(tx, id);
          const still = await tx.canvas.findFirst({
            where: { id, deletedAt: { lt: cutoff } },
            select: { id: true },
          });
          if (still) await purgeCanvas(tx, id);
        });
      }
      return doomed.length;
    },
    { ...options, batchSize: CANVAS_PURGE_BATCH_SIZE },
  );
}

export function createVersionRetentionHandler(
  prisma: PrismaClient,
): OutboxHandler {
  return async (job, context) => {
    const remains = await runBatchedRetention(
      () => prisma.$executeRaw`
        WITH ranked AS (
          SELECT "id", ROW_NUMBER() OVER (PARTITION BY "canvasId" ORDER BY "createdAt" DESC, "id" DESC) AS rank
          FROM "CanvasVersion"
          WHERE "kind" = 'MANUAL'
        ), doomed AS (
          SELECT "id" FROM ranked WHERE rank > ${LAUNCH_LIMITS.versionsPerCanvas} LIMIT ${RETENTION_BATCH_SIZE}
        )
        DELETE FROM "CanvasVersion" version USING doomed WHERE version."id" = doomed."id"
      `,
      { deadlineAt: retentionDeadline(context), signal: context?.signal },
    );
    if (remains) await enqueueContinuation(prisma, job);
  };
}

export function createMaintenanceRetentionHandler(
  prisma: PrismaClient,
): OutboxHandler {
  return async (job, context) => {
    const idempotencyCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const candidateCutoff = new Date(Date.now() - 60 * 60 * 1000);
    const deadlineAt = retentionDeadline(context);
    const keysRemain = await runBatchedRetention(
      () => prisma.$executeRaw`
        DELETE FROM "IdempotencyKey" WHERE "id" IN (
          SELECT "id" FROM "IdempotencyKey" WHERE "createdAt" < ${idempotencyCutoff}
          ORDER BY "createdAt" ASC LIMIT ${RETENTION_BATCH_SIZE}
        )
      `,
      { deadlineAt, signal: context?.signal },
    );
    const candidatesRemain = await runBatchedRetention(
      () =>
        prisma.$transaction((tx) =>
          dropThumbnailCandidates(
            tx,
            { createdAt: { lt: candidateCutoff } },
            RETENTION_BATCH_SIZE,
          ),
        ),
      { deadlineAt, signal: context?.signal },
    );
    const checkpointsRemain = await pruneWorkspaceCheckpoints(prisma, {
      deadlineAt,
      signal: context?.signal,
    });
    const signInRemain = await pruneSignInRecords(prisma, {
      deadlineAt,
      signal: context?.signal,
    });
    const uploadsRemain = await runBatchedRetention(
      () => failStalePendingUploads(prisma, STALE_UPLOAD_BATCH_SIZE),
      {
        batchSize: STALE_UPLOAD_BATCH_SIZE,
        deadlineAt,
        signal: context?.signal,
      },
    );
    // For owners who do not come back to look at their export.
    await closeAbandonedAccountExports(prisma);
    // The worker did this when it started; a web process of the version before
    // may have queued some since.
    await resumeFileDeletions(prisma);
    const outboxCutoff = new Date(
      Date.now() - COMPLETED_OUTBOX_RETENTION_DAYS * 86_400_000,
    );
    const outboxRemain = await runBatchedRetention(
      () =>
        pruneCompletedOutboxJobs(prisma, {
          cutoff: outboxCutoff,
          keepTypes: OUTBOX_PRUNE_KEEP_TYPES,
          batchSize: RETENTION_BATCH_SIZE,
        }),
      { deadlineAt, signal: context?.signal },
    );
    if (
      keysRemain ||
      candidatesRemain ||
      checkpointsRemain ||
      signInRemain ||
      uploadsRemain ||
      outboxRemain
    ) {
      await enqueueContinuation(prisma, job);
    }
  };
}

/** Invitations stay this long after they were answered, used or ran out. */
export const ENDED_INVITATION_RETENTION_DAYS = 30;

/**
 * Deletes sessions that ran out (they hold an IP address and a browser) and
 * invitations that ended ENDED_INVITATION_RETENTION_DAYS ago (they hold an
 * email address). A live session or an open invitation never matches, so a
 * rerun is a no-op. Returns whether work may remain.
 */
export async function pruneSignInRecords(
  prisma: PrismaClient,
  options: { deadlineAt: number; signal?: AbortSignal },
) {
  const now = new Date();
  const cutoff = new Date(
    now.getTime() - ENDED_INVITATION_RETENTION_DAYS * 86_400_000,
  );
  const sessions = await runBatchedRetention(
    // The date is asked again on the deleted row: a session renewed since the
    // inner read is kept.
    () => prisma.$executeRaw`
      DELETE FROM "Session" WHERE "expiresAt" < ${now} AND "id" IN (
        SELECT "id" FROM "Session" WHERE "expiresAt" < ${now}
        ORDER BY "expiresAt" ASC LIMIT ${RETENTION_BATCH_SIZE}
      )
    `,
    options,
  );
  const shareInvitations = await runBatchedRetention(
    () => prisma.$executeRaw`
      DELETE FROM "CanvasShareInvitation" WHERE "id" IN (
        SELECT "id" FROM "CanvasShareInvitation"
        WHERE LEAST("respondedAt", "expiresAt") < ${cutoff}
        LIMIT ${RETENTION_BATCH_SIZE}
      )
    `,
    options,
  );
  const registrationInvites = await runBatchedRetention(
    () => prisma.$executeRaw`
      DELETE FROM "RegistrationInvite" WHERE "id" IN (
        SELECT "id" FROM "RegistrationInvite"
        WHERE LEAST("usedAt", "expiresAt") < ${cutoff}
        LIMIT ${RETENTION_BATCH_SIZE}
      )
    `,
    options,
  );
  return sessions || shareInvitations || registrationInvites;
}

/**
 * Prunes WorkspaceCheckpoint rows past the retention policy (see
 * workspaceCheckpointRetention): older than the age limit, or beyond the
 * newest maxPerScope of their (scopeType, scopeId). A checkpoint an open,
 * approved or executing bulk suggestion names is kept: running it requires
 * the checkpoint. Deleting only rows that violate the policy makes a rerun
 * a no-op. Returns whether work may remain.
 */
export async function pruneWorkspaceCheckpoints(
  prisma: PrismaClient,
  options: { deadlineAt: number; signal?: AbortSignal },
) {
  const { days, maxPerScope } = workspaceCheckpointRetention();
  const cutoff = new Date(Date.now() - days * 86_400_000);
  const aged = await runBatchedRetention(
    () => prisma.$executeRaw`
      DELETE FROM "WorkspaceCheckpoint" WHERE "id" IN (
        SELECT checkpoint."id" FROM "WorkspaceCheckpoint" checkpoint
        WHERE checkpoint."createdAt" < ${cutoff}
          AND NOT EXISTS (
            SELECT 1 FROM "Suggestion" suggestion
            WHERE suggestion."status" IN ('OPEN', 'APPROVED', 'EXECUTING')
              AND suggestion."payload"->>'checkpointId' = checkpoint."id"
          )
        ORDER BY checkpoint."createdAt" ASC
        LIMIT ${RETENTION_BATCH_SIZE}
      )
    `,
    options,
  );
  const surplus = await runBatchedRetention(
    () => prisma.$executeRaw`
      WITH ranked AS (
        SELECT "id", ROW_NUMBER() OVER (
          PARTITION BY "scopeType", "scopeId" ORDER BY "createdAt" DESC, "id" DESC
        ) AS rank
        FROM "WorkspaceCheckpoint"
      ), doomed AS (
        SELECT ranked."id" FROM ranked
        WHERE ranked.rank > ${maxPerScope}
          AND NOT EXISTS (
            SELECT 1 FROM "Suggestion" suggestion
            WHERE suggestion."status" IN ('OPEN', 'APPROVED', 'EXECUTING')
              AND suggestion."payload"->>'checkpointId' = ranked."id"
          )
        LIMIT ${RETENTION_BATCH_SIZE}
      )
      DELETE FROM "WorkspaceCheckpoint" checkpoint USING doomed
      WHERE checkpoint."id" = doomed."id"
    `,
    options,
  );
  return aged || surplus;
}
