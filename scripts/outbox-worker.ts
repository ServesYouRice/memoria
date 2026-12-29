import "../src/lib/env";
import { shutdownTelemetry, startTelemetry } from "../src/lib/telemetry/otel";
import { closeRedisConnection } from "../src/lib/cache/redis-client";
import { prisma } from "../src/lib/db";
import { runOutboxWorker } from "../src/lib/outbox/worker";
import { resumeFileDeletions } from "../src/lib/outbox/file-deletion";
import { readOutboxQueueAges } from "../src/lib/outbox/repository";
import { stopSignal } from "../src/lib/operations/worker-stop";
import { createLogger } from "../src/lib/logger";
import { createHeartbeat } from "./lib/heartbeat.mjs";
import { createUploadDeleteHandler } from "../src/lib/uploads/outbox-handler";
import {
  DIRECT_UPLOAD_EXPIRE_JOB,
  createDirectUploadExpireHandler,
} from "../src/lib/uploads/direct-upload";
import {
  createDeliveryProbeEmailHandler,
  createRegistrationInviteEmailHandler,
  createShareDecisionEmailHandler,
  createShareInvitationEmailHandler,
  createPasswordResetEmailHandler,
  createVerificationEmailHandler,
  PASSWORD_RESET_EMAIL_JOB,
} from "../src/lib/email/outbox-handler";
import {
  createCanvasEventHandler,
  createCanvasRestoreEventHandler,
} from "../src/lib/collaboration/event-outbox-handler";
import {
  createTrashRetentionHandler,
  createVersionRetentionHandler,
  createMaintenanceRetentionHandler,
} from "../src/lib/retention/outbox-handler";
import {
  createAutoRetentionHandler,
  createAutoSnapshotHandler,
} from "../src/lib/versions/outbox-handler";
import {
  AUTO_RETENTION_JOB,
  AUTO_SNAPSHOT_JOB,
} from "../src/lib/versions/policy";
import { createBookmarkRefreshHandler } from "../src/lib/bookmarks/outbox-handler";
import {
  createThumbnailDeleteHandler,
  createThumbnailStoreHandler,
} from "../src/lib/thumbnails/outbox-handler";
import {
  createAccountExportBuildHandler,
  createAccountExportDeleteHandler,
} from "../src/lib/account-export/outbox-handler";
import { accountExportTimeoutMs } from "../src/lib/account-export/constants";
import {
  UPLOAD_NOTE_JOB,
  UPLOAD_NOTE_TIMEOUT_MS,
  createUploadNoteHandler,
} from "../src/lib/uploads/upload-note";
import {
  LINK_ENRICH_JOB,
  LINK_ENRICH_TIMEOUT_MS,
  createLinkEnrichmentHandler,
} from "../src/lib/services/link-enrichment";
import {
  CANVAS_LINKS_BACKFILL_JOB,
  createCanvasLinksBackfillHandler,
} from "../src/lib/canvas/arrow-links";
import {
  PAGE_COPY_BACKFILL_JOB,
  PAGE_COPY_BACKFILL_TIMEOUT_MS,
  PAGE_COPY_JOB,
  PAGE_COPY_TIMEOUT_MS,
  createPageCopyBackfillHandler,
  createPageCopyHandler,
} from "../src/lib/services/page-copy";
import {
  BOOKMARK_IMPORT_JOB,
  BOOKMARK_IMPORT_TIMEOUT_MS,
  createBookmarkImportHandler,
} from "../src/lib/import/bookmark-import";
import {
  HOME_BOARD_JOB,
  createHomeBoardProposalHandler,
  enqueueHomeBoardProposal,
} from "../src/lib/agents/home-board";
import {
  RECAP_EMAIL_JOB,
  RECAP_SWEEP_JOB,
  RECAP_USER_JOB,
  RECAP_USER_TIMEOUT_MS,
  createWeeklyRecapEmailHandler,
  createWeeklyRecapHandler,
  createWeeklyRecapSweepHandler,
} from "../src/lib/recap/weekly-recap";
import {
  UPLOAD_COPY_JOB,
  UPLOAD_COPY_TIMEOUT_MS,
  createUploadCopyHandler,
} from "../src/lib/uploads/copy-upload";
import {
  PDF_READ_JOB,
  PDF_READ_TIMEOUT_MS,
  createPdfReadHandler,
} from "../src/lib/pdf/outbox-handler";
import {
  REMINDER_EMAIL_JOB,
  REMINDER_FIRE_JOB,
  REMINDER_SWEEP_JOB,
  createReminderEmailHandler,
  createReminderFireHandler,
  createReminderSweepHandler,
} from "../src/lib/reminders/item-reminders";
import {
  VIDEO_TRANSCRIPT_JOB,
  VIDEO_TRANSCRIPT_TIMEOUT_MS,
  createVideoTranscriptHandler,
} from "../src/lib/video/video-items";

const signal = stopSignal("outbox-worker");

// IMP-151: OTLP traces and metrics, off unless an endpoint is set.
await startTelemetry("memoria-worker");

const logger = createLogger("outbox-worker");
let queueObservation: Promise<void> | undefined;
const queueTimer = setInterval(() => {
  if (queueObservation) return;
  queueObservation = readOutboxQueueAges(prisma)
    .then((queueAgeSeconds) => {
      logger.info(
        { queueAgeSeconds, memory: process.memoryUsage() },
        "Outbox queue age by class",
      );
    })
    .catch((error: unknown) =>
      logger.warn({ error }, "Outbox queue observation failed"),
    )
    .finally(() => {
      queueObservation = undefined;
    });
}, 30_000);
queueTimer.unref();
signal.addEventListener("abort", () => clearInterval(queueTimer), {
  once: true,
});

// Not worth stopping for: the daily maintenance job does the same.
await resumeFileDeletions(prisma)
  .then((count) => {
    if (count > 0) logger.info({ count }, "File deletions given more tries");
  })
  .catch((error: unknown) =>
    logger.warn({ error }, "File deletions could not be given more tries"),
  );

await runOutboxWorker({
  prisma,
  handlers: {
    "upload.delete": createUploadDeleteHandler(prisma),
    [UPLOAD_COPY_JOB]: createUploadCopyHandler(prisma),
    [DIRECT_UPLOAD_EXPIRE_JOB]: createDirectUploadExpireHandler(prisma),
    "email.delivery-probe": createDeliveryProbeEmailHandler(),
    "email.verification": createVerificationEmailHandler(prisma),
    [PASSWORD_RESET_EMAIL_JOB]: createPasswordResetEmailHandler(prisma),
    "email.share-invitation": createShareInvitationEmailHandler(prisma),
    "email.share-decision": createShareDecisionEmailHandler(prisma),
    "email.registration-invite": createRegistrationInviteEmailHandler(prisma),
    "canvas.event.publish": createCanvasEventHandler(prisma),
    "canvas.restore.publish": createCanvasRestoreEventHandler(prisma),
    "retention.trash": createTrashRetentionHandler(prisma),
    "retention.versions": createVersionRetentionHandler(prisma),
    "retention.maintenance": createMaintenanceRetentionHandler(prisma),
    [AUTO_SNAPSHOT_JOB]: createAutoSnapshotHandler(prisma),
    [AUTO_RETENTION_JOB]: createAutoRetentionHandler(prisma),
    "bookmark.refresh": createBookmarkRefreshHandler(prisma),
    "thumbnail.store": createThumbnailStoreHandler(prisma),
    "thumbnail.delete": createThumbnailDeleteHandler(prisma),
    "account-export.build": createAccountExportBuildHandler(prisma),
    "account-export.delete": createAccountExportDeleteHandler(prisma),
    [UPLOAD_NOTE_JOB]: createUploadNoteHandler(prisma),
    // An enriched Inbox link gets a suggested home board (IMP-066).
    [LINK_ENRICH_JOB]: createLinkEnrichmentHandler(prisma, {
      afterEnriched: async (tx, event) => {
        await enqueueHomeBoardProposal(tx, event);
      },
    }),
    [HOME_BOARD_JOB]: createHomeBoardProposalHandler(prisma),
    [PAGE_COPY_JOB]: createPageCopyHandler(prisma),
    [PAGE_COPY_BACKFILL_JOB]: createPageCopyBackfillHandler(prisma),
    [CANVAS_LINKS_BACKFILL_JOB]: createCanvasLinksBackfillHandler(prisma),
    [BOOKMARK_IMPORT_JOB]: createBookmarkImportHandler(prisma),
    [RECAP_SWEEP_JOB]: createWeeklyRecapSweepHandler(prisma),
    [RECAP_USER_JOB]: createWeeklyRecapHandler(prisma),
    [RECAP_EMAIL_JOB]: createWeeklyRecapEmailHandler(prisma),
    [REMINDER_SWEEP_JOB]: createReminderSweepHandler(prisma),
    [REMINDER_FIRE_JOB]: createReminderFireHandler(prisma),
    [REMINDER_EMAIL_JOB]: createReminderEmailHandler(prisma),
    [PDF_READ_JOB]: createPdfReadHandler(prisma),
    // Off unless VIDEO_TRANSCRIPT_FETCH=true (IMP-114, DEC-018).
    [VIDEO_TRANSCRIPT_JOB]: createVideoTranscriptHandler(prisma),
  },
  signal,
  leaseMs: Number(process.env.OUTBOX_LEASE_MS || 30_000),
  handlerTimeoutMs: Number(process.env.OUTBOX_HANDLER_TIMEOUT_MS || 15_000),
  handlerTimeoutMsByType: {
    "account-export.build": accountExportTimeoutMs(),
    [UPLOAD_NOTE_JOB]: UPLOAD_NOTE_TIMEOUT_MS,
    [LINK_ENRICH_JOB]: LINK_ENRICH_TIMEOUT_MS,
    [PAGE_COPY_JOB]: PAGE_COPY_TIMEOUT_MS,
    [PAGE_COPY_BACKFILL_JOB]: PAGE_COPY_BACKFILL_TIMEOUT_MS,
    [CANVAS_LINKS_BACKFILL_JOB]: 120_000,
    [BOOKMARK_IMPORT_JOB]: BOOKMARK_IMPORT_TIMEOUT_MS,
    [RECAP_USER_JOB]: RECAP_USER_TIMEOUT_MS,
    [UPLOAD_COPY_JOB]: UPLOAD_COPY_TIMEOUT_MS,
    [PDF_READ_JOB]: PDF_READ_TIMEOUT_MS,
    [VIDEO_TRANSCRIPT_JOB]: VIDEO_TRANSCRIPT_TIMEOUT_MS,
  },
  concurrency: Number(process.env.OUTBOX_CONCURRENCY || 4),
  onProgress: createHeartbeat((error) =>
    logger.error({ error }, "The heartbeat file could not be written"),
  ),
});
clearInterval(queueTimer);
await queueObservation;
await closeRedisConnection();
await prisma.$disconnect();
await shutdownTelemetry();
logger.info("Worker stopped");
process.exit(0);
