import { createHash, randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { PassThrough } from "node:stream";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AccountExportStatus,
  UploadAssetStatus,
  type PrismaClient,
} from "@/generated/prisma/client";

const storage = vi.hoisted(() => ({
  written: Buffer.alloc(0),
  write: vi.fn(),
  read: vi.fn(),
  remove: vi.fn(),
}));
const outbox = vi.hoisted(() => ({ enqueue: vi.fn(), enqueueMany: vi.fn() }));

vi.mock("@/lib/uploads/private-storage", () => ({
  writePrivateUploadStream: storage.write,
  readPrivateUploadObject: storage.read,
  deletePrivateUploadObject: storage.remove,
}));
vi.mock("@/lib/outbox/enqueue", () => ({
  enqueueOutboxJob: outbox.enqueue,
  enqueueOutboxJobs: outbox.enqueueMany,
}));

import {
  createAccountExportBuildHandler,
  buildArchive,
  writeChunk,
} from "@/lib/account-export/outbox-handler";
import {
  ACCOUNT_EXPORT_RETENTION_MS,
  accountExportTimeoutMs,
} from "@/lib/account-export/constants";
import { OutboxDeferError } from "@/lib/outbox/types";

const exportId = "clexportxxxxxxxxxxxxxxxxx";
const userId = "cluserxxxxxxxxxxxxxxxxxxx";

function fakePrisma(
  options: {
    cancelDuringBuild?: boolean;
    withUpload?: boolean;
    initialStatus?: AccountExportStatus;
    startedAt?: Date | null;
  } = {},
) {
  let status = options.initialStatus ?? AccountExportStatus.QUEUED;
  let checks = 0;
  const exportRecord = {
    id: exportId,
    userId,
    status,
    formatVersion: 2,
    storageMode: "local",
    storageKey: null,
    byteSize: null,
    sha256: null,
    manifest: null,
    lastError: null,
    cancelRequestedAt: null,
    startedAt: options.startedAt ?? null,
    completedAt: null,
    expiresAt: new Date("2026-08-30T12:00:00.000Z"),
    createdAt: new Date("2026-08-29T12:00:00.000Z"),
    updatedAt: new Date("2026-08-29T12:00:00.000Z"),
  };
  const accountExport = {
    findUnique: vi.fn(async (query: { select?: unknown }) => {
      if (query.select) {
        checks += 1;
        return {
          status:
            options.cancelDuringBuild && checks >= 2
              ? AccountExportStatus.CANCELLED
              : status,
          cancelRequestedAt:
            options.cancelDuringBuild && checks >= 2 ? new Date() : null,
        };
      }
      return { ...exportRecord, status };
    }),
    update: vi.fn(async (query: { data: { status?: AccountExportStatus } }) => {
      status = query.data.status || status;
      return { ...exportRecord, status };
    }),
    updateMany: vi.fn(
      async (query: { data: { status?: AccountExportStatus } }) => {
        status = query.data.status || status;
        return { count: 1 };
      },
    ),
  };
  const emptyPage = () => vi.fn().mockResolvedValue([]);
  const client = {
    accountExport,
    user: {
      findUnique: vi.fn().mockResolvedValue({
        id: userId,
        email: "owner@example.com",
        emailVerified: true,
        emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
        name: "Owner",
        image: null,
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      }),
    },
    workspace: { findMany: emptyPage() },
    canvas: { findMany: emptyPage() },
    canvasItem: { findMany: emptyPage() },
    canvasVersion: { findMany: emptyPage() },
    itemPlacement: { findMany: emptyPage() },
    itemConnection: { findMany: emptyPage() },
    itemReminder: { findMany: emptyPage() },
    itemPageCopy: { findMany: emptyPage() },
    itemPageCapture: { findMany: emptyPage() },
    itemTranscript: { findMany: emptyPage() },
    itemVideoNote: { findMany: emptyPage() },
    canvasShare: { findMany: emptyPage() },
    comment: { findMany: emptyPage() },
    activity: { findMany: emptyPage() },
    notificationPreference: { findMany: emptyPage() },
    uploadAsset: {
      findMany: vi.fn().mockImplementation(async (query) =>
        query.cursor
          ? []
          : options.withUpload
            ? [
                {
                  id: "asset-1",
                  canvasId: "canvas-1",
                  storageKey: "uploads/user/asset-1",
                  storageMode: "local",
                  filename: "note.txt",
                  mimeType: "text/plain",
                  size: 5,
                  status: UploadAssetStatus.ACTIVE,
                  createdAt: new Date("2026-08-29T12:00:00.000Z"),
                },
              ]
            : [],
      ),
    },
    $transaction: vi.fn(async (callback: (tx: unknown) => unknown) =>
      callback(client),
    ),
  };
  return { client: client as unknown as PrismaClient, accountExport };
}

function job() {
  return {
    id: "cljobxxxxxxxxxxxxxxxxxxxx",
    payload: { exportId },
    attempts: 1,
    maxAttempts: 3,
  } as never;
}

describe("account export outbox handler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storage.written = Buffer.alloc(0);
    storage.write.mockImplementation(
      async (_mode: string, _key: string, body: AsyncIterable<Uint8Array>) => {
        const chunks: Buffer[] = [];
        for await (const chunk of body) chunks.push(Buffer.from(chunk));
        storage.written = Buffer.concat(chunks);
      },
    );
    storage.read.mockResolvedValue({
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("hello"));
          controller.close();
        },
      }),
      contentLength: 5,
      contentType: "text/plain",
      etag: 'W/"upload"',
    });
  });

  it("writes a versioned, checksummed archive and includes authorized upload bytes", async () => {
    const { client, accountExport } = fakePrisma({ withUpload: true });

    await createAccountExportBuildHandler(client)(job());

    expect(storage.write).toHaveBeenCalledWith(
      "local",
      `account-exports/${userId}/${exportId}/cljobxxxxxxxxxxxxxxxxxxxx-1.jsonl.gz`,
      expect.anything(),
      "application/gzip",
      expect.any(Number),
      undefined,
    );
    const lines = gunzipSync(storage.written)
      .toString("utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { recordType: string; value: any });
    expect(lines[0]).toMatchObject({
      recordType: "manifest",
      value: { formatVersion: 2 },
    });
    expect(lines.some((line) => line.recordType === "profile")).toBe(true);
    const uploadChunk = lines.find(
      (line) => line.recordType === "uploadObjectChunk",
    );
    expect(Buffer.from(uploadChunk!.value.data, "base64").toString()).toBe(
      "hello",
    );
    expect(lines.at(-1)?.recordType).toBe("manifestEnd");

    const completion = accountExport.updateMany.mock.calls.find(
      ([query]) => query.data.status === AccountExportStatus.COMPLETED,
    );
    expect(completion?.[0].data).toMatchObject({
      byteSize: BigInt(storage.written.length),
      sha256: createHash("sha256").update(storage.written).digest("hex"),
      manifest: expect.objectContaining({ formatVersion: 2 }),
    });
    // The time to download starts when the archive is ready, not when it was
    // asked for, and the file is deleted at that same moment.
    const { completedAt, expiresAt } = completion![0].data as unknown as {
      completedAt: Date;
      expiresAt: Date;
    };
    expect(expiresAt.getTime() - completedAt.getTime()).toBe(
      ACCOUNT_EXPORT_RETENTION_MS,
    );
    expect(outbox.enqueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: "account-export.delete",
        nextRunAt: expiresAt,
      }),
    );
  });

  it("includes video transcripts and notes at moments (IMP-114)", async () => {
    const { client } = fakePrisma();
    const raw = client as unknown as Record<
      string,
      { findMany: ReturnType<typeof vi.fn> }
    >;
    raw.itemTranscript!.findMany = vi
      .fn()
      .mockResolvedValueOnce([
        { itemId: "item-1", url: "https://youtu.be/x", text: "0:05 Words" },
      ])
      .mockResolvedValue([]);
    raw.itemVideoNote!.findMany = vi
      .fn()
      .mockResolvedValueOnce([
        { id: "note-1", itemId: "item-1", seconds: 65, text: "Key point" },
      ])
      .mockResolvedValue([]);

    await createAccountExportBuildHandler(client)(job());

    const lines = gunzipSync(storage.written)
      .toString("utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { recordType: string; value: any });
    expect(lines).toContainEqual(
      expect.objectContaining({
        recordType: "itemTranscript",
        value: expect.objectContaining({ text: "0:05 Words" }),
      }),
    );
    expect(lines).toContainEqual(
      expect.objectContaining({
        recordType: "itemVideoNote",
        value: expect.objectContaining({ seconds: 65, text: "Key point" }),
      }),
    );
    expect(raw.itemVideoNote!.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { item: { canvas: { userId } } },
      }),
    );
  });

  it("streams large version snapshots before loading their bodies and preserves their JSON", async () => {
    const { client } = fakePrisma();
    const snapshot = JSON.stringify({
      items: [{ text: "large 🙂 history ".repeat(40_000) }],
    });
    const points = Array.from(snapshot);
    let versionSent = false;
    vi.mocked(client.canvasVersion.findMany).mockImplementation(
      async (query: any) => {
        if (versionSent) return [];
        versionSent = true;
        // Model the old query actually returning the full body.
        return [
          {
            id: "version-1",
            canvasId: "canvas-1",
            name: "Saved",
            ...(query.select.snapshot
              ? { snapshot: JSON.parse(snapshot) }
              : {}),
          },
        ] as never;
      },
    );
    const query = vi.fn(
      async (_strings: TemplateStringsArray, ...values: any[]) => {
        const [offset, size] = values;
        return [
          { chunk: points.slice(offset - 1, offset - 1 + size).join("") },
        ];
      },
    );
    client.$queryRaw = query as never;
    await createAccountExportBuildHandler(client)(job());
    expect(client.canvasVersion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.not.objectContaining({ snapshot: true }),
      }),
    );
    expect(query.mock.calls.length).toBeGreaterThan(2);
    const records = gunzipSync(storage.written)
      .toString()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      records.find((row) => row.recordType === "canvasVersion").value.snapshot,
    ).toEqual(JSON.parse(snapshot));
    for (const [_strings, ...values] of query.mock.calls) {
      expect(values).toContain(userId);
      expect(values[1]).toBeLessThanOrEqual(256 * 1024);
    }
  });

  it("exports placements, connections and personal reminders within their ownership boundaries", async () => {
    const { client } = fakePrisma();
    for (const [delegate, row] of [
      [
        client.itemPlacement,
        {
          id: "placement-1",
          itemId: "item-1",
          canvasId: "canvas-1",
          positionX: 10,
        },
      ],
      [
        client.itemConnection,
        {
          id: "connection-1",
          fromId: "item-1",
          toId: "item-2",
          label: "Because",
        },
      ],
      [
        client.itemReminder,
        { id: "reminder-1", userId, itemId: "item-1", remindAt: new Date() },
      ],
    ] as const) {
      vi.mocked(delegate.findMany)
        .mockResolvedValueOnce([row] as never)
        .mockResolvedValue([]);
    }
    await createAccountExportBuildHandler(client)(job());
    const records = gunzipSync(storage.written)
      .toString()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    for (const recordType of [
      "itemPlacement",
      "itemConnection",
      "itemReminder",
    ]) {
      expect(records).toContainEqual(expect.objectContaining({ recordType }));
    }
    expect(client.itemPlacement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { canvas: { userId }, item: { canvas: { userId } } },
      }),
    );
    expect(client.itemReminder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId } }),
    );
    expect(client.itemConnection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          canvas: { userId },
          fromItem: { canvas: { userId } },
          toItem: { canvas: { userId } },
        },
      }),
    );
  });

  it("cancels between snapshot slices without uploading a partial archive", async () => {
    const { client, accountExport } = fakePrisma();
    vi.mocked(client.canvasVersion.findMany).mockResolvedValueOnce([
      { id: "version-1" },
    ] as never);
    const query = vi.fn(async () => {
      accountExport.findUnique.mockResolvedValueOnce({
        status: AccountExportStatus.CANCELLED,
        cancelRequestedAt: new Date(),
      } as never);
      return [{ chunk: '{"text":"' }];
    });
    client.$queryRaw = query as never;
    await createAccountExportBuildHandler(client)(job());
    expect(query).toHaveBeenCalledTimes(1);
    expect(storage.write).not.toHaveBeenCalled();
    expect(accountExport.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: AccountExportStatus.CANCELLED,
        }),
      }),
    );
  });

  it("allows an operator to export all records beyond hosted size limits to a private file", async () => {
    const { client } = fakePrisma();
    const directory = await mkdtemp(join(tmpdir(), "memoria-export-test-"));
    try {
      await expect(
        buildArchive(client, {
          exportId,
          userId,
          outputPath: join(directory, "limited.gz"),
          budgets: { maxUncompressedBytes: 16, maxArchiveBytes: 16 },
        }),
      ).rejects.toThrow("input budget");
      const outputPath = join(directory, "full.gz");
      const result = await buildArchive(client, {
        exportId,
        userId,
        outputPath,
        budgets: {
          maxUncompressedBytes: Number.MAX_SAFE_INTEGER,
          maxArchiveBytes: Number.MAX_SAFE_INTEGER,
        },
      });
      const archive = await readFile(outputPath);
      expect(result.sha256).toBe(
        createHash("sha256").update(archive).digest("hex"),
      );
      expect(gunzipSync(archive).toString()).toContain(
        '"recordType":"manifestEnd"',
      );
      expect((await stat(outputPath)).mode & 0o777).toBe(0o600);
      expect(storage.write).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not restart a fresh running delivery", async () => {
    const startedAt = new Date();
    const { client, accountExport } = fakePrisma({
      initialStatus: AccountExportStatus.RUNNING,
      startedAt,
    });

    // It defers the job to the end of the stale window instead of
    // acknowledging it (which would strand the export RUNNING forever).
    const outcome = await createAccountExportBuildHandler(client)(job()).then(
      () => null,
      (error: unknown) => error,
    );

    expect(outcome).toBeInstanceOf(OutboxDeferError);
    const windowMs = Math.max(accountExportTimeoutMs() * 2, 60_000);
    expect(
      (outcome as OutboxDeferError).retryAt.getTime(),
    ).toBeGreaterThanOrEqual(startedAt.getTime() + windowMs);
    expect(accountExport.updateMany).not.toHaveBeenCalled();
    expect(storage.write).not.toHaveBeenCalled();
  });

  it("takes over a running export once its stale window has passed", async () => {
    const windowMs = Math.max(accountExportTimeoutMs() * 2, 60_000);
    const { client, accountExport } = fakePrisma({
      initialStatus: AccountExportStatus.RUNNING,
      startedAt: new Date(Date.now() - windowMs - 1_000),
    });

    await createAccountExportBuildHandler(client)(job());

    expect(accountExport.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { status: AccountExportStatus.RUNNING },
      data: { status: AccountExportStatus.RUNNING },
    });
    expect(storage.write).toHaveBeenCalled();
  });

  it("does not install an older archive after another attempt takes ownership", async () => {
    const { client, accountExport } = fakePrisma();
    const update = accountExport.updateMany.getMockImplementation()!;
    let currentStartedAt: Date | undefined;
    accountExport.updateMany.mockImplementation(async (query: any) => {
      if (query.data.status === AccountExportStatus.RUNNING) {
        currentStartedAt = query.data.startedAt;
      }
      if (
        query.data.status === AccountExportStatus.COMPLETED &&
        query.where.startedAt &&
        query.where.startedAt.getTime() !== currentStartedAt?.getTime()
      )
        return { count: 0 };
      return update(query);
    });
    const write = storage.write.getMockImplementation()!;
    storage.write.mockImplementationOnce(async (...args) => {
      await write(...args);
      // A newer delivery takes the RUNNING row while this upload finishes.
      currentStartedAt = new Date(currentStartedAt!.getTime() + 1_000);
    });
    await createAccountExportBuildHandler(client)(job());
    expect(storage.remove).toHaveBeenCalledWith(
      "local",
      `account-exports/${userId}/${exportId}/cljobxxxxxxxxxxxxxxxxxxxx-1.jsonl.gz`,
      undefined,
    );
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it("stops between bounded pages when cancellation is requested", async () => {
    const { client, accountExport } = fakePrisma({ cancelDuringBuild: true });

    await createAccountExportBuildHandler(client)(job());

    expect(storage.write).not.toHaveBeenCalled();
    expect(accountExport.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: AccountExportStatus.CANCELLED,
        }),
      }),
    );
  });

  it("fails the export instead of hanging when the archive budget trips between writes", async () => {
    const previous = process.env.ACCOUNT_EXPORT_MAX_ARCHIVE_BYTES;
    process.env.ACCOUNT_EXPORT_MAX_ARCHIVE_BYTES = "1";
    const chunkCount = 40;
    const chunkSize = 8 * 1024;
    const { client, accountExport } = fakePrisma({ withUpload: true });
    (
      client.uploadAsset.findMany as unknown as ReturnType<typeof vi.fn>
    ).mockResolvedValue([
      {
        id: "asset-1",
        canvasId: "canvas-1",
        storageKey: "uploads/user/asset-1",
        storageMode: "local",
        filename: "photo.bin",
        mimeType: "application/octet-stream",
        size: chunkCount * chunkSize,
        status: UploadAssetStatus.ACTIVE,
        createdAt: new Date("2026-08-29T12:00:00.000Z"),
      },
    ]);
    // Incompressible chunks with a pause between them: the gzip output trips
    // the 1-byte archive budget while the loop awaits the next upload chunk.
    let sent = 0;
    storage.read.mockResolvedValue({
      body: new ReadableStream({
        async pull(controller) {
          if (sent >= chunkCount) {
            controller.close();
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
          controller.enqueue(new Uint8Array(randomBytes(chunkSize)));
          sent += 1;
        },
      }),
      contentLength: chunkCount * chunkSize,
      contentType: "application/octet-stream",
      etag: 'W/"upload"',
    });

    try {
      const outcome = await Promise.race([
        createAccountExportBuildHandler(client)(job()).then(() => "settled"),
        new Promise((resolve) => setTimeout(() => resolve("hung"), 4_000)),
      ]);

      expect(outcome).toBe("settled");
      expect(accountExport.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: AccountExportStatus.FAILED,
            lastError: expect.stringContaining("archive budget"),
          }),
        }),
      );
    } finally {
      if (previous === undefined)
        delete process.env.ACCOUNT_EXPORT_MAX_ARCHIVE_BYTES;
      else process.env.ACCOUNT_EXPORT_MAX_ARCHIVE_BYTES = previous;
    }
  }, 10_000);

  it("does not leave the pipeline rejection unhandled when the job aborts mid-read", async () => {
    const { client } = fakePrisma();
    let releaseUser!: (value: unknown) => void;
    (
      client.user.findUnique as unknown as ReturnType<typeof vi.fn>
    ).mockImplementation(
      () => new Promise((resolve) => (releaseUser = resolve)),
    );
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const controller = new AbortController();
    try {
      const run = createAccountExportBuildHandler(client)(job(), {
        signal: controller.signal,
      } as never);
      const settled = run.then(
        () => "resolved",
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(releaseUser).toBeTypeOf("function"));
      controller.abort(new Error("job deadline"));
      for (let i = 0; i < 5; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(unhandled).not.toHaveBeenCalled();

      releaseUser({ id: userId, email: "owner@example.com" });
      const outcome = await settled;
      expect(outcome).toBeInstanceOf(Error);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("writeChunk", () => {
  it("rejects promptly when the stream is destroyed while waiting for drain", async () => {
    const stream = new PassThrough({ highWaterMark: 4 });
    const failure = new Error("archive budget");
    let pipelineError: unknown;
    const completion = new Promise<void>((_resolve, reject) => {
      stream.on("error", (error) => {
        pipelineError ??= error;
        reject(error);
      });
    });
    completion.catch(() => undefined);

    const pending = writeChunk(stream, Buffer.alloc(64), {
      getFailure: () => pipelineError,
      completion,
    });
    stream.destroy(failure);

    await expect(pending).rejects.toBe(failure);
    await expect(
      writeChunk(stream, Buffer.alloc(64), {
        getFailure: () => pipelineError,
        completion,
      }),
    ).rejects.toBe(failure);
  }, 1_000);
});
