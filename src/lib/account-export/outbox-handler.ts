import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { z } from "zod";
import {
  AccountExportStatus,
  UploadAssetStatus,
  type Prisma,
  type PrismaClient,
} from "@/generated/prisma/client";
import {
  OutboxDeferError,
  isLastAttempt,
  type OutboxHandler,
} from "@/lib/outbox/types";
import { createLogger } from "@/lib/logger";
import { enqueueOutboxJob } from "@/lib/outbox/enqueue";
import {
  deletePrivateUploadObject,
  readPrivateUploadObject,
  writePrivateUploadStream,
} from "@/lib/uploads/private-storage";
import { incrementOperationalCounter } from "@/lib/operations/runtime-metrics";
import {
  ACCOUNT_EXPORT_EXCLUSIONS,
  ACCOUNT_EXPORT_FORMAT_VERSION,
  ACCOUNT_EXPORT_PAGE_SIZE,
  ACCOUNT_EXPORT_RETENTION_MS,
  ACCOUNT_EXPORT_SNAPSHOT_CHARS,
  ACCOUNT_EXPORT_SCOPES,
  accountExportBudgets,
  accountExportStaleWindowMs,
} from "./constants";
import {
  attemptStorageKey,
  enqueueAttemptFileDeletion,
  exportFileDeletion,
  lateDeletionDelayMs,
  queuedDeletionDelayMs,
} from "./attempt-files";

const logger = createLogger("account-export");

const buildPayloadSchema = z.object({ exportId: z.string().cuid() }).strict();
const deletePayloadSchema = z
  .object({
    exportId: z.string().cuid().optional(),
    storageMode: z.string().min(1).max(32),
    storageKey: z.string().min(1).max(1024),
  })
  .strict();

class ExportCancelledError extends Error {
  readonly retryable = false;

  constructor() {
    super("Account export was cancelled");
    this.name = "ExportCancelledError";
  }
}

class ExportLimitError extends Error {
  readonly retryable = false;

  constructor(detail: string) {
    super(detail);
    this.name = "ExportLimitError";
  }
}

type RecordCounts = Record<string, number>;

function serializeRecord(record: unknown): Buffer {
  return Buffer.from(
    `${JSON.stringify(record, (_key, value) =>
      typeof value === "bigint" ? value.toString() : value,
    )}\n`,
    "utf8",
  );
}

/**
 * Writes one chunk to the archive's head stream and waits for backpressure to
 * clear. Once the pipeline has failed (archive budget, disk error) a
 * destroyed stream emits neither 'drain' nor 'error', so the write rejects
 * with the pipeline's own error instead of waiting forever.
 */
export async function writeChunk(
  stream: NodeJS.WritableStream & { destroyed?: boolean },
  chunk: Buffer,
  options: {
    getFailure: () => unknown;
    completion: Promise<unknown>;
    signal?: AbortSignal;
  },
) {
  const closedError = () => new Error("Account export archive stream closed");
  const failure = options.getFailure();
  if (failure !== undefined) throw failure;
  if (options.signal?.aborted) {
    throw options.signal.reason || new Error("Export aborted");
  }
  if (stream.destroyed) {
    await options.completion;
    throw closedError();
  }
  if (stream.write(chunk)) return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const settle = (error?: unknown) => {
      if (settled) return;
      settled = true;
      stream.removeListener("drain", onDrain);
      stream.removeListener("error", onError);
      stream.removeListener("close", onClose);
      options.signal?.removeEventListener("abort", onAbort);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onDrain = () => settle();
    const onError = (error: unknown) => settle(error);
    const onClose = () => {
      options.completion.then(
        () => settle(options.getFailure() ?? closedError()),
        (error: unknown) => settle(error),
      );
    };
    const onAbort = () =>
      settle(options.signal?.reason || new Error("Export aborted"));
    stream.on("drain", onDrain);
    stream.on("error", onError);
    stream.on("close", onClose);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    // The stream may have been destroyed by the write itself.
    if (stream.destroyed) onClose();
  });
}

async function assertNotCancelled(
  prisma: PrismaClient,
  exportId: string,
  signal?: AbortSignal,
) {
  if (signal?.aborted) throw signal.reason || new Error("Export aborted");
  const current = await prisma.accountExport.findUnique({
    where: { id: exportId },
    select: { status: true, cancelRequestedAt: true },
  });
  if (
    !current ||
    current.cancelRequestedAt ||
    current.status === AccountExportStatus.CANCELLED
  ) {
    throw new ExportCancelledError();
  }
}

export async function buildArchive(
  prisma: PrismaClient,
  input: {
    exportId: string;
    userId: string;
    outputPath: string;
    signal?: AbortSignal;
    /** Operator-only recovery path; never supplied from an HTTP request. */
    budgets?: ReturnType<typeof accountExportBudgets>;
  },
) {
  const budgets = input.budgets ?? accountExportBudgets();
  const gzip = createGzip({ level: 6 });
  const output = createWriteStream(input.outputPath, {
    flags: "wx",
    mode: 0o600,
  });
  const archiveHash = createHash("sha256");
  let archiveBytes = 0;
  let uncompressedBytes = 0;
  const counts: RecordCounts = {};
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      archiveBytes += chunk.length;
      if (archiveBytes > budgets.maxArchiveBytes) {
        callback(
          new ExportLimitError(
            `Account export exceeds the ${budgets.maxArchiveBytes}-byte archive budget`,
          ),
        );
        return;
      }
      archiveHash.update(chunk);
      callback(null, chunk);
    },
  });
  const completion = pipeline(gzip, meter, output, { signal: input.signal });
  // Observe the pipeline from the start: it can fail while the producer awaits
  // a database or storage read, and that rejection must not go unhandled.
  let pipelineError: unknown;
  completion.catch((error: unknown) => {
    pipelineError ??= error;
  });

  const writeBytes = async (chunk: Buffer) => {
    if (input.signal?.aborted) {
      throw input.signal.reason || new Error("Export aborted");
    }
    uncompressedBytes += chunk.length;
    if (uncompressedBytes > budgets.maxUncompressedBytes) {
      throw new ExportLimitError(
        `Account export exceeds the ${budgets.maxUncompressedBytes}-byte input budget`,
      );
    }
    await writeChunk(gzip, chunk, {
      getFailure: () => pipelineError,
      completion,
      signal: input.signal,
    });
  };
  const write = async (recordType: string, value: unknown) => {
    await writeBytes(serializeRecord({ recordType, value }));
    counts[recordType] = (counts[recordType] || 0) + 1;
  };

  // Pages continue after the last key by value (`gt`), never with a Prisma
  // `cursor`: a cursor row that is deleted meanwhile yields an empty page, and
  // one that left the section makes `skip` drop a row of the account. Both
  // would leave rows out of the archive without an error.
  const writePages = async <T extends { id: string }>(
    recordType: string,
    fetchPage: (cursor: string | undefined) => Promise<T[]>,
  ) => {
    let cursor: string | undefined;
    for (;;) {
      await assertNotCancelled(prisma, input.exportId, input.signal);
      const rows = await fetchPage(cursor);
      for (const row of rows) await write(recordType, row);
      if (rows.length < ACCOUNT_EXPORT_PAGE_SIZE) return;
      cursor = rows.at(-1)!.id;
    }
  };

  try {
    await write("manifest", {
      format: "memoria-account-export",
      formatVersion: ACCOUNT_EXPORT_FORMAT_VERSION,
      exportId: input.exportId,
      generatedAt: new Date().toISOString(),
      encoding: "gzip-compressed JSON Lines",
      checksum: "SHA-256 of the complete compressed archive",
      scopes: ACCOUNT_EXPORT_SCOPES,
      exclusions: ACCOUNT_EXPORT_EXCLUSIONS,
      uploadEncoding:
        "uploadObjectChunk.data is independently base64 encoded and ordered by sequence",
    });

    const user = await prisma.user.findUnique({
      where: { id: input.userId },
      select: {
        id: true,
        email: true,
        emailVerified: true,
        emailVerifiedAt: true,
        name: true,
        image: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (!user) throw new ExportCancelledError();
    await write("profile", user);

    await writePages("workspace", (cursor) =>
      prisma.workspace.findMany({
        where: {
          userId: input.userId,
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: ACCOUNT_EXPORT_PAGE_SIZE,
        select: {
          id: true,
          name: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    );
    await writePages("canvas", (cursor) =>
      prisma.canvas.findMany({
        where: {
          userId: input.userId,
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: ACCOUNT_EXPORT_PAGE_SIZE,
        select: {
          id: true,
          name: true,
          workspaceId: true,
          zoomLevel: true,
          panX: true,
          panY: true,
          isPublic: true,
          isTemplate: true,
          templateDescription: true,
          templateCategory: true,
          usageCount: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    );
    await writePages("canvasItem", (cursor) =>
      prisma.canvasItem.findMany({
        where: {
          canvas: { userId: input.userId },
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: ACCOUNT_EXPORT_PAGE_SIZE,
        select: {
          id: true,
          canvasId: true,
          type: true,
          positionX: true,
          positionY: true,
          width: true,
          height: true,
          zIndex: true,
          content: true,
          tags: true,
          version: true,
          deletedAt: true,
          createdById: true,
          updatedById: true,
          deletedById: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    );
    // Saved page text of the account's links (IMP-094), trash included.
    {
      let cursor: string | undefined;
      for (;;) {
        await assertNotCancelled(prisma, input.exportId, input.signal);
        const rows = await prisma.itemPageCopy.findMany({
          where: {
            item: { canvas: { userId: input.userId } },
            ...(cursor ? { itemId: { gt: cursor } } : {}),
          },
          orderBy: { itemId: "asc" },
          take: ACCOUNT_EXPORT_PAGE_SIZE,
          select: {
            itemId: true,
            url: true,
            text: true,
            readAt: true,
            archiveUrl: true,
            archiveCheckedAt: true,
          },
        });
        for (const row of rows) await write("itemPageCopy", row);
        if (rows.length < ACCOUNT_EXPORT_PAGE_SIZE) break;
        cursor = rows.at(-1)!.itemId;
      }
    }
    // Which uploads are the picture and PDF of which saved link (IMP-110);
    // the files themselves are in the upload records below.
    {
      let cursor: string | undefined;
      for (;;) {
        await assertNotCancelled(prisma, input.exportId, input.signal);
        const rows = await prisma.itemPageCapture.findMany({
          where: {
            item: { canvas: { userId: input.userId } },
            ...(cursor ? { itemId: { gt: cursor } } : {}),
          },
          orderBy: { itemId: "asc" },
          take: ACCOUNT_EXPORT_PAGE_SIZE,
          select: {
            itemId: true,
            url: true,
            imageAssetId: true,
            pdfAssetId: true,
            capturedAt: true,
          },
        });
        for (const row of rows) await write("itemPageCapture", row);
        if (rows.length < ACCOUNT_EXPORT_PAGE_SIZE) break;
        cursor = rows.at(-1)!.itemId;
      }
    }
    // Video transcripts and notes at moments (IMP-114), trash included.
    {
      let cursor: string | undefined;
      for (;;) {
        await assertNotCancelled(prisma, input.exportId, input.signal);
        const rows = await prisma.itemTranscript.findMany({
          where: {
            item: { canvas: { userId: input.userId } },
            ...(cursor ? { itemId: { gt: cursor } } : {}),
          },
          orderBy: { itemId: "asc" },
          take: ACCOUNT_EXPORT_PAGE_SIZE,
          select: {
            itemId: true,
            url: true,
            text: true,
            source: true,
            language: true,
            fetchedAt: true,
            updatedAt: true,
          },
        });
        for (const row of rows) await write("itemTranscript", row);
        if (rows.length < ACCOUNT_EXPORT_PAGE_SIZE) break;
        cursor = rows.at(-1)!.itemId;
      }
    }
    await writePages("itemVideoNote", (cursor) =>
      prisma.itemVideoNote.findMany({
        where: {
          item: { canvas: { userId: input.userId } },
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: ACCOUNT_EXPORT_PAGE_SIZE,
        select: {
          id: true,
          itemId: true,
          authorId: true,
          seconds: true,
          text: true,
          createdAt: true,
        },
      }),
    );
    // Fetch metadata only. Snapshots can be much larger than the entire worker
    // heap, so slice their JSON inside PostgreSQL before crossing the wire.
    let versionCursor: string | undefined;
    for (;;) {
      await assertNotCancelled(prisma, input.exportId, input.signal);
      const versions = await prisma.canvasVersion.findMany({
        where: {
          canvas: { userId: input.userId },
          ...(versionCursor ? { id: { gt: versionCursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: ACCOUNT_EXPORT_PAGE_SIZE,
        select: {
          id: true,
          canvasId: true,
          name: true,
          createdAt: true,
        },
      });
      for (const version of versions) {
        const prefix = serializeRecord({
          recordType: "canvasVersion",
          value: version,
        });
        await writeBytes(
          Buffer.from(`${prefix.toString("utf8").slice(0, -3)},"snapshot":`),
        );
        for (let offset = 1; ; offset += ACCOUNT_EXPORT_SNAPSHOT_CHARS) {
          await assertNotCancelled(prisma, input.exportId, input.signal);
          const rows = await prisma.$queryRaw<Array<{ chunk: string }>>`
            SELECT substring(v."snapshot"::text FROM ${offset}::integer FOR ${ACCOUNT_EXPORT_SNAPSHOT_CHARS}::integer) AS "chunk"
            FROM "CanvasVersion" v JOIN "Canvas" c ON c."id" = v."canvasId"
            WHERE v."id" = ${version.id} AND c."userId" = ${input.userId}
          `;
          if (!rows[0])
            throw new Error("Version disappeared during account export");
          if (rows[0].chunk === "") break;
          await writeBytes(Buffer.from(rows[0].chunk, "utf8"));
        }
        await writeBytes(Buffer.from("}}\n"));
        counts.canvasVersion = (counts.canvasVersion || 0) + 1;
      }
      if (versions.length < ACCOUNT_EXPORT_PAGE_SIZE) break;
      versionCursor = versions.at(-1)!.id;
    }
    await writePages("itemPlacement", (cursor) =>
      prisma.itemPlacement.findMany({
        where: {
          canvas: { userId: input.userId },
          item: { canvas: { userId: input.userId } },
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: ACCOUNT_EXPORT_PAGE_SIZE,
      }),
    );
    await writePages("itemConnection", (cursor) =>
      prisma.itemConnection.findMany({
        where: {
          canvas: { userId: input.userId },
          fromItem: { canvas: { userId: input.userId } },
          toItem: { canvas: { userId: input.userId } },
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: ACCOUNT_EXPORT_PAGE_SIZE,
      }),
    );
    await writePages("itemReminder", (cursor) =>
      prisma.itemReminder.findMany({
        where: {
          userId: input.userId,
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: ACCOUNT_EXPORT_PAGE_SIZE,
      }),
    );
    await writePages("canvasShare", (cursor) =>
      prisma.canvasShare.findMany({
        where: {
          canvas: { userId: input.userId },
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: ACCOUNT_EXPORT_PAGE_SIZE,
        select: {
          id: true,
          canvasId: true,
          email: true,
          recipientId: true,
          role: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    );
    await writePages("comment", (cursor) =>
      prisma.comment.findMany({
        where: {
          OR: [
            { userId: input.userId },
            { item: { canvas: { userId: input.userId } } },
          ],
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: ACCOUNT_EXPORT_PAGE_SIZE,
        select: {
          id: true,
          itemId: true,
          userId: true,
          content: true,
          deletedAt: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    );
    await writePages("activity", (cursor) =>
      prisma.activity.findMany({
        where: {
          userId: input.userId,
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: ACCOUNT_EXPORT_PAGE_SIZE,
        select: {
          id: true,
          type: true,
          canvasId: true,
          canvasName: true,
          itemId: true,
          metadata: true,
          createdAt: true,
        },
      }),
    );
    await writePages("notificationPreference", (cursor) =>
      prisma.notificationPreference.findMany({
        where: {
          userId: input.userId,
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: ACCOUNT_EXPORT_PAGE_SIZE,
        select: {
          id: true,
          type: true,
          inAppEnabled: true,
          emailEnabled: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    );

    let uploadCursor: string | undefined;
    for (;;) {
      await assertNotCancelled(prisma, input.exportId, input.signal);
      const assets = await prisma.uploadAsset.findMany({
        where: {
          userId: input.userId,
          ...(uploadCursor ? { id: { gt: uploadCursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: ACCOUNT_EXPORT_PAGE_SIZE,
        select: {
          id: true,
          canvasId: true,
          storageKey: true,
          storageMode: true,
          filename: true,
          mimeType: true,
          size: true,
          status: true,
          createdAt: true,
        },
      });
      for (const asset of assets) {
        await write("uploadMetadata", {
          id: asset.id,
          canvasId: asset.canvasId,
          filename: asset.filename,
          mimeType: asset.mimeType,
          size: asset.size,
          status: asset.status,
          createdAt: asset.createdAt,
          objectIncluded: asset.status === UploadAssetStatus.ACTIVE,
        });
        if (asset.status !== UploadAssetStatus.ACTIVE) continue;
        await assertNotCancelled(prisma, input.exportId, input.signal);
        const object = await readPrivateUploadObject(
          asset.storageMode,
          asset.storageKey,
        );
        const objectHash = createHash("sha256");
        let objectBytes = 0;
        let sequence = 0;
        await write("uploadObjectStart", {
          assetId: asset.id,
          filename: asset.filename,
          mimeType: asset.mimeType,
          expectedBytes: asset.size,
        });
        const stream = Readable.fromWeb(object.body as never);
        for await (const rawChunk of stream) {
          await assertNotCancelled(prisma, input.exportId, input.signal);
          const chunk = Buffer.from(rawChunk as Uint8Array);
          objectHash.update(chunk);
          objectBytes += chunk.length;
          await write("uploadObjectChunk", {
            assetId: asset.id,
            sequence,
            data: chunk.toString("base64"),
          });
          sequence += 1;
        }
        if (objectBytes !== asset.size) {
          throw new ExportLimitError(
            `Upload ${asset.id} size changed during export`,
          );
        }
        await write("uploadObjectEnd", {
          assetId: asset.id,
          bytes: objectBytes,
          chunks: sequence,
          sha256: objectHash.digest("hex"),
        });
      }
      if (assets.length < ACCOUNT_EXPORT_PAGE_SIZE) break;
      uploadCursor = assets.at(-1)!.id;
    }

    const manifest = {
      formatVersion: ACCOUNT_EXPORT_FORMAT_VERSION,
      scopes: ACCOUNT_EXPORT_SCOPES,
      exclusions: ACCOUNT_EXPORT_EXCLUSIONS,
      counts,
      uncompressedBytes,
    };
    await write("manifestEnd", manifest);
    gzip.end();
    await completion;
    return {
      manifest,
      sha256: archiveHash.digest("hex"),
      byteSize: archiveBytes,
    };
  } catch (error) {
    gzip.destroy(error as Error);
    await completion.catch(() => undefined);
    throw error;
  }
}

export function createAccountExportBuildHandler(
  prisma: PrismaClient,
): OutboxHandler {
  return async (job, context) => {
    const { exportId } = buildPayloadSchema.parse(job.payload);
    const exportRecord = await prisma.accountExport.findUnique({
      where: { id: exportId },
    });
    if (
      !exportRecord ||
      exportRecord.status === AccountExportStatus.COMPLETED ||
      exportRecord.status === AccountExportStatus.CANCELLED ||
      exportRecord.status === AccountExportStatus.EXPIRED
    ) {
      return;
    }
    if (exportRecord.cancelRequestedAt) {
      await prisma.accountExport.updateMany({
        where: {
          id: exportId,
          status: {
            in: [AccountExportStatus.QUEUED, AccountExportStatus.RUNNING],
          },
        },
        data: { status: AccountExportStatus.CANCELLED },
      });
      return;
    }

    // Only one worker may own the build transition. A stale outbox lease can
    // cause a second delivery while the original handler is still finishing;
    // refusing to restart a fresh RUNNING export prevents competing writers
    // from overwriting or deleting the completed archive. A process killed
    // after the transition is recoverable once its timeout window is stale,
    // so a delivery inside the window defers the job to the window's end
    // rather than acknowledging it (which would strand the export RUNNING).
    // The window (2x the handler deadline, at least 60s) outlasts any
    // earlier delivery's handler.
    const staleWindowMs = accountExportStaleWindowMs();
    const staleBefore = new Date(Date.now() - staleWindowMs);
    if (
      exportRecord.status === AccountExportStatus.RUNNING &&
      exportRecord.startedAt &&
      exportRecord.startedAt >= staleBefore
    ) {
      throw new OutboxDeferError(
        new Date(exportRecord.startedAt.getTime() + staleWindowMs + 1_000),
        "Account export is still running",
      );
    }
    const canTakeOwnership =
      exportRecord.status === AccountExportStatus.QUEUED ||
      exportRecord.status === AccountExportStatus.RUNNING;
    if (!canTakeOwnership) return;
    // This attempt's ownership token: a late failure may only change the row
    // while it is still RUNNING under this same startedAt.
    const attemptStartedAt = new Date();
    const started = await prisma.accountExport.updateMany({
      where: {
        id: exportId,
        ...(exportRecord.status === AccountExportStatus.QUEUED
          ? { status: AccountExportStatus.QUEUED }
          : {
              status: AccountExportStatus.RUNNING,
              ...(exportRecord.startedAt
                ? { startedAt: { lt: staleBefore } }
                : { startedAt: null }),
            }),
        cancelRequestedAt: null,
      },
      data: {
        status: AccountExportStatus.RUNNING,
        startedAt: attemptStartedAt,
        lastError: null,
      },
    });
    if (started.count !== 1) return;

    const tempDirectory = await mkdtemp(join(tmpdir(), "memoria-export-"));
    const outputPath = join(tempDirectory, `${exportId}.jsonl.gz`);
    // Each delivery gets an isolated key. If a stale worker eventually wakes
    // after a takeover, its losing object can be deleted without touching the
    // archive installed by the winning transaction.
    const storageKey = attemptStorageKey(exportRecord, job.id, job.attempts);
    let storageAttempted = false;
    try {
      const result = await buildArchive(prisma, {
        exportId,
        userId: exportRecord.userId,
        outputPath,
        signal: context?.signal,
      });
      await assertNotCancelled(prisma, exportId, context?.signal);
      const metadata = await stat(outputPath);
      storageAttempted = true;
      await writePrivateUploadStream(
        exportRecord.storageMode,
        storageKey,
        createReadStream(outputPath),
        "application/gzip",
        metadata.size,
        context?.signal,
      );
      // The 24 hours start when the archive is ready, not when it was asked
      // for: a long wait in the queue must not eat the time to download it.
      const completedAt = new Date();
      const expiresAt = new Date(
        completedAt.getTime() + ACCOUNT_EXPORT_RETENTION_MS,
      );
      const installation = await prisma.$transaction(async (tx) => {
        const update = await tx.accountExport.updateMany({
          where: {
            id: exportId,
            status: AccountExportStatus.RUNNING,
            startedAt: attemptStartedAt,
            cancelRequestedAt: null,
          },
          data: {
            status: AccountExportStatus.COMPLETED,
            storageKey,
            byteSize: BigInt(result.byteSize),
            sha256: result.sha256,
            manifest: result.manifest as unknown as Prisma.InputJsonValue,
            completedAt,
            expiresAt,
            lastError: null,
          },
        });
        if (update.count !== 1) {
          const current = await tx.accountExport.findUnique({
            where: { id: exportId },
            select: {
              status: true,
              cancelRequestedAt: true,
              storageKey: true,
            },
          });
          return {
            installed: false as const,
            status: current?.status,
            cancelRequestedAt: current?.cancelRequestedAt,
            storageKey: current?.storageKey,
          };
        }
        await enqueueOutboxJob(
          tx,
          exportFileDeletion({
            dedupeKey: `account-export.delete:${exportId}`,
            nextRunAt: expiresAt,
            exportId,
            storageMode: exportRecord.storageMode,
            storageKey,
          }),
        );
        // An earlier attempt that died may have left its archive.
        await enqueueAttemptFileDeletion(tx, {
          accountExport: exportRecord,
          job,
          reason: "closed",
          keepStorageKey: storageKey,
        });
        return { installed: true as const };
      });
      if (!installation.installed) {
        // Keep an object only when this transaction installed this exact key.
        // A competing/stale delivery must never delete an archive that another
        // worker has already marked COMPLETED.
        const keepObject =
          installation.status === AccountExportStatus.COMPLETED &&
          installation.storageKey === storageKey;
        if (!keepObject) {
          await deletePrivateUploadObject(
            exportRecord.storageMode,
            storageKey,
            context?.signal,
          );
          storageAttempted = false;
        }
        if (
          !installation.status ||
          installation.status === AccountExportStatus.CANCELLED ||
          installation.cancelRequestedAt
        ) {
          throw new ExportCancelledError();
        }
        return;
      }
      // Ownership of the object is now represented by the durable completed
      // row and its delete job; later errors must not remove it.
      storageAttempted = false;
      incrementOperationalCounter("account_exports_completed_total");
      incrementOperationalCounter(
        "account_export_bytes_total",
        result.byteSize,
      );
    } catch (error) {
      if (storageAttempted) {
        await deletePrivateUploadObject(
          exportRecord.storageMode,
          storageKey,
        ).catch(() => undefined);
      }
      if (error instanceof ExportCancelledError) {
        await prisma.accountExport.updateMany({
          where: {
            id: exportId,
            status: {
              in: [AccountExportStatus.QUEUED, AccountExportStatus.RUNNING],
            },
          },
          data: {
            status: AccountExportStatus.CANCELLED,
            storageKey: null,
          },
        });
        incrementOperationalCounter("account_exports_cancelled_total");
        return;
      }
      const terminal =
        error instanceof ExportLimitError ||
        isLastAttempt(job, context?.signal);
      // A cancellation, a newer attempt or its completion wins over this
      // attempt's late failure (startedAt is TIMESTAMP(3), so the Date
      // round-trips exactly).
      await prisma.$transaction(async (tx) => {
        const failed = await tx.accountExport.updateMany({
          where: {
            id: exportId,
            status: AccountExportStatus.RUNNING,
            startedAt: attemptStartedAt,
            cancelRequestedAt: null,
          },
          data: {
            status: terminal
              ? AccountExportStatus.FAILED
              : AccountExportStatus.QUEUED,
            lastError:
              error instanceof Error
                ? error.message.slice(0, 500)
                : "Account export failed",
          },
        });
        if (terminal && failed.count === 1) {
          await enqueueAttemptFileDeletion(tx, {
            accountExport: exportRecord,
            job,
            reason: "closed",
          });
        }
      });
      incrementOperationalCounter("account_exports_failed_total");
      // A size limit is an expected terminal outcome for this user request;
      // keep it out of the worker dead-letter queue after recording FAILED.
      if (error instanceof ExportLimitError) return;
      throw error;
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  };
}

export function createAccountExportDeleteHandler(
  prisma: PrismaClient,
): OutboxHandler {
  return async (job, context) => {
    const payload = deletePayloadSchema.parse(job.payload);
    // A late deletion waits until no attempt can still write the file. This
    // worker runs the attempts, so its own delay counts, not the one of the
    // process that queued the job.
    const queuedDelayMs = queuedDeletionDelayMs(job.dedupeKey);
    const delayMs = lateDeletionDelayMs();
    if (queuedDelayMs !== null && queuedDelayMs !== delayMs) {
      logger.warn(
        { jobId: job.id, queuedDelayMs, delayMs },
        "ACCOUNT_EXPORT_TIMEOUT_MS differs between the web process and the worker; set the same value for both",
      );
      const due = new Date(job.createdAt.getTime() + delayMs);
      if (due.getTime() > Date.now()) {
        throw new OutboxDeferError(due, "An export attempt may still run");
      }
    }
    if (!payload.exportId) {
      // Meant for what a failed attempt left. A finished export's own file is
      // deleted by the job that names the export.
      const inUse = await prisma.accountExport.findFirst({
        where: {
          storageKey: payload.storageKey,
          status: AccountExportStatus.COMPLETED,
        },
        select: { id: true },
      });
      if (inUse) return;
    }
    await deletePrivateUploadObject(
      payload.storageMode,
      payload.storageKey,
      context?.signal,
    );
    if (payload.exportId) {
      await prisma.accountExport.updateMany({
        where: { id: payload.exportId },
        data: {
          status: AccountExportStatus.EXPIRED,
          storageKey: null,
        },
      });
    }
  };
}
