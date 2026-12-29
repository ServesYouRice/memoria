/**
 * An export's file must go even when storage is down for hours, and also when
 * the web process and the worker know different build deadlines.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";

const remove = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());
vi.mock("@/lib/uploads/private-storage", () => ({
  writePrivateUploadStream: vi.fn(),
  readPrivateUploadObject: vi.fn(),
  deletePrivateUploadObject: remove,
}));
vi.mock("@/lib/logger", () => ({
  createLogger: () => ({ info: vi.fn(), warn, error: vi.fn() }),
}));

import { enqueueAttemptFileDeletion } from "@/lib/account-export/attempt-files";
import { createAccountExportDeleteHandler } from "@/lib/account-export/outbox-handler";
import {
  FILE_DELETION_ALERT_ATTEMPTS,
  FILE_DELETION_ATTEMPTS,
  FILE_DELETION_JOBS,
  defaultMaxAttempts,
} from "@/lib/outbox/file-deletion";
import { DIRECT_UPLOAD_EXPIRE_JOB } from "@/lib/uploads/direct-upload";
import { retryDelayMs } from "@/lib/outbox/repository";
import { RESOURCE_BUDGETS } from "@/lib/policy/resource-budgets";
import { OutboxDeferError } from "@/lib/outbox/types";

const MINUTE = 60_000;
const NOW = new Date("2026-12-29T12:00:00.000Z");

/** The jobs a web process with this deadline queues for one closed export. */
async function queued(timeoutMs: number) {
  vi.stubEnv("ACCOUNT_EXPORT_TIMEOUT_MS", String(timeoutMs));
  const createMany = vi.fn();
  await enqueueAttemptFileDeletion(
    { outboxJob: { createMany } } as unknown as Prisma.TransactionClient,
    {
      accountExport: { id: "export-1", userId: "user-1", storageMode: "s3" },
      job: { id: "job-1", attempts: 1, maxAttempts: 1 },
      reason: "cancelled",
    },
  );
  return createMany.mock.calls[0]![0].data as {
    dedupeKey: string;
    maxAttempts: number;
    nextRunAt?: Date;
    payload: object;
  }[];
}

const run = (job: object) =>
  createAccountExportDeleteHandler({
    accountExport: { findFirst: async () => null },
  } as unknown as PrismaClient)({
    id: "delete-1",
    createdAt: NOW,
    ...job,
  } as never);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  remove.mockReset();
  warn.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("deleting an account export's file", () => {
  it("is tried for more than a day, with pauses that only grow", async () => {
    const pauses = Array.from(
      { length: FILE_DELETION_ATTEMPTS - 1 },
      (_, index) => retryDelayMs(index + 1),
    );
    expect(pauses).toEqual([...pauses].sort((a, b) => a - b));
    const total = pauses.reduce((sum, pause) => sum + pause, 0);
    expect(total).toBeGreaterThan(24 * 60 * MINUTE);
    // The alert still comes after minutes, not after those days.
    const untilAlert = pauses
      .slice(0, FILE_DELETION_ALERT_ATTEMPTS - 1)
      .reduce((sum, pause) => sum + pause, 0);
    expect(untilAlert).toBeLessThan(5 * MINUTE);

    const jobs = await queued(10 * MINUTE);
    expect(jobs).toHaveLength(2);
    for (const job of jobs) {
      expect(job.maxAttempts).toBe(FILE_DELETION_ATTEMPTS);
    }
  });

  it("has the same patience for every kind of stored file, and only for those", () => {
    expect([...FILE_DELETION_JOBS].sort()).toEqual([
      "account-export.delete",
      "thumbnail.delete",
      "upload.delete",
      DIRECT_UPLOAD_EXPIRE_JOB,
    ]);
    for (const type of FILE_DELETION_JOBS) {
      expect(defaultMaxAttempts(type)).toBe(FILE_DELETION_ATTEMPTS);
    }
    expect(defaultMaxAttempts("email.verification")).toBeUndefined();
  });

  it("runs late deletions at their time when both processes agree", async () => {
    const late = (await queued(10 * MINUTE))[1]!;
    expect(late.nextRunAt).toEqual(new Date(NOW.getTime() + 21 * MINUTE));
    await run(late);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("waits for the worker's longer deadline and says that they differ", async () => {
    const late = (await queued(10 * MINUTE))[1]!;
    vi.stubEnv("ACCOUNT_EXPORT_TIMEOUT_MS", String(30 * MINUTE));
    vi.setSystemTime(late.nextRunAt!);

    const early = await run(late).catch((error: unknown) => error);
    expect(early).toBeInstanceOf(OutboxDeferError);
    const due = new Date(NOW.getTime() + 61 * MINUTE);
    expect((early as OutboxDeferError).retryAt).toEqual(due);
    expect(remove).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        queuedDelayMs: 21 * MINUTE,
        delayMs: 61 * MINUTE,
      }),
      expect.stringContaining("ACCOUNT_EXPORT_TIMEOUT_MS"),
    );

    vi.setSystemTime(due);
    await run(late);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("does not wait when the worker's deadline is the shorter one", async () => {
    const late = (await queued(30 * MINUTE))[1]!;
    vi.stubEnv("ACCOUNT_EXPORT_TIMEOUT_MS", String(10 * MINUTE));
    vi.setSystemTime(late.nextRunAt!);
    await run(late);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("gets the same deadline into both containers", () => {
    const compose = readFileSync("docker-compose.yml", "utf8");
    expect(
      compose.match(
        /ACCOUNT_EXPORT_TIMEOUT_MS: \$\{ACCOUNT_EXPORT_TIMEOUT_MS:-600000\}/g,
      ),
    ).toHaveLength(2);
  });

  it("gets the size limits, with the built-in defaults, into the worker", () => {
    const { maxUncompressedBytes, maxArchiveBytes } =
      RESOURCE_BUDGETS.accountExport;
    const compose = readFileSync("docker-compose.yml", "utf8");
    const start = compose.indexOf("\n  outbox-worker:");
    expect(start).toBeGreaterThan(0);
    const worker = compose.slice(start, compose.indexOf("healthcheck:", start));
    for (const [name, bytes] of [
      ["ACCOUNT_EXPORT_MAX_INPUT_BYTES", maxUncompressedBytes],
      ["ACCOUNT_EXPORT_MAX_ARCHIVE_BYTES", maxArchiveBytes],
    ]) {
      expect(worker).toContain(`${name}: \${${name}:-${bytes}}`);
    }
  });
});
