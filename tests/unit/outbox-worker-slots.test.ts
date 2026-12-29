import type { OutboxJob, PrismaClient } from "@/generated/prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const repository = vi.hoisted(() => ({
  claimOutboxJobs: vi.fn(),
  completeOutboxJob: vi.fn(),
  failOutboxJob: vi.fn(),
  deferOutboxJob: vi.fn(),
  renewOutboxLease: vi.fn(),
}));
const incrementOperationalCounter = vi.hoisted(() => vi.fn());
const log = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@/lib/outbox/repository", () => repository);
vi.mock("@/lib/operations/runtime-metrics", () => ({
  incrementOperationalCounter,
}));
vi.mock("@/lib/logger", () => ({ createLogger: () => log }));

import { runOutboxWorker } from "@/lib/outbox/worker";
import { OutboxDeferError } from "@/lib/outbox/types";

function job(id: string): OutboxJob {
  const now = new Date();
  return {
    id,
    type: "test.job",
    payload: {},
    dedupeKey: null,
    status: "RUNNING",
    attempts: 1,
    maxAttempts: 8,
    nextRunAt: now,
    leaseOwner: "worker-test",
    leaseExpiresAt: new Date(now.getTime() + 1_000),
    lastError: null,
    completedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

const prisma = {} as PrismaClient;

beforeEach(() => {
  vi.clearAllMocks();
  repository.claimOutboxJobs.mockReset();
  repository.completeOutboxJob.mockReset().mockResolvedValue(true);
  repository.failOutboxJob.mockReset().mockResolvedValue(true);
  repository.renewOutboxLease.mockReset().mockResolvedValue(true);
  repository.deferOutboxJob.mockReset().mockResolvedValue(true);
});

const baseOptions = {
  prisma,
  owner: "worker-test",
  handlerTimeoutMs: 500,
  leaseMs: 2_000,
  pollMs: 1,
};

describe("outbox worker state-write failures", () => {
  it("keeps polling when recording a job outcome rejects", async () => {
    const controller = new AbortController();
    let claims = 0;
    repository.claimOutboxJobs.mockImplementation(async () => {
      claims += 1;
      if (claims === 1) return [job("ok"), job("bad")];
      // Both outcome writes have failed by now; abort only after polling on.
      if (log.error.mock.calls.length === 2 && claims >= 3) controller.abort();
      return [];
    });
    // processJob records a failed completion as a failure, so the database
    // stays down for failOutboxJob: both jobs end with a rejected write.
    repository.completeOutboxJob.mockRejectedValueOnce(new Error("db blip"));
    repository.failOutboxJob.mockRejectedValue(new Error("db blip"));

    await expect(
      runOutboxWorker({
        ...baseOptions,
        signal: controller.signal,
        concurrency: 2,
        handlers: {
          "test.job": async (claimed) => {
            if (claimed.id === "bad") throw new Error("handler failed");
          },
        },
      }),
    ).resolves.toBeUndefined();

    expect(claims).toBeGreaterThanOrEqual(3);
    expect(repository.completeOutboxJob).toHaveBeenCalledTimes(1);
    expect(repository.failOutboxJob).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledTimes(2);
  });
});

describe("outbox worker slots", () => {
  it("starts password reset mail during blocked exports and enrichment without starving older work", async () => {
    const controller = new AbortController();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queue = [
      { ...job("export-1"), type: "account-export.build" },
      { ...job("enrich-1"), type: "item.link-enrich" },
      { ...job("export-2"), type: "account-export.build" },
      { ...job("reset"), type: "email.password-reset" },
    ];
    const started: string[] = [];
    repository.claimOutboxJobs.mockImplementation(async (_prisma, options) => {
      const claimed = queue
        .filter((row) => options.types.includes(row.type))
        .slice(0, options.limit);
      for (const row of claimed) queue.splice(queue.indexOf(row), 1);
      return claimed;
    });
    const startedAt = Date.now();
    let mailDelay = Infinity;
    const worker = runOutboxWorker({
      ...baseOptions,
      signal: controller.signal,
      concurrency: 3,
      handlerTimeoutMs: 5_000,
      leaseMs: 10_000,
      handlers: Object.fromEntries(
        [
          "account-export.build",
          "item.link-enrich",
          "email.password-reset",
        ].map((type) => [
          type,
          async (row: OutboxJob) => {
            started.push(row.id);
            if (row.type === "email.password-reset") {
              mailDelay = Date.now() - startedAt;
              return;
            }
            await blocked;
          },
        ]),
      ),
    });
    try {
      await vi.waitFor(() => expect(started).toContain("reset"), {
        timeout: 1_000,
      });
      expect(mailDelay).toBeLessThan(1_000);
      expect(started).toContain("export-1");
      expect(started).toContain("enrich-1");
      expect(started).not.toContain("export-2");
      release();
      await vi.waitFor(() => expect(started).toContain("export-2"));
    } finally {
      controller.abort();
      release();
      await worker;
    }
  });

  it.each([
    // Each kind gets its turn, so neither waits for the other's queue to end.
    [
      "one background slot",
      2,
      20,
      ["other-1", "deletion-1", "other-2", "deletion-2"],
    ],
    [
      "three background slots",
      4,
      400,
      ["deletion-1", "other-1", "other-2", "other-3"],
    ],
  ])(
    "runs one file deletion at a time in %s",
    async (_name, concurrency, deletionTimeoutMs, first) => {
      const controller = new AbortController();
      const row = (id: string) => ({
        ...job(id),
        type: id.startsWith("deletion") ? "upload.delete" : "test.job",
      });
      const queue = [1, 2, 3, 4]
        .map((n) => row(`deletion-${n}`))
        .concat([1, 2, 3].map((n) => row(`other-${n}`)));
      repository.claimOutboxJobs.mockImplementation(async (_db, options) => {
        const claimed = queue
          .filter((entry) => options.types.includes(entry.type))
          .slice(0, options.limit);
        for (const entry of claimed) queue.splice(queue.indexOf(entry), 1);
        return claimed;
      });
      const started: string[] = [];
      const worker = runOutboxWorker({
        ...baseOptions,
        signal: controller.signal,
        concurrency,
        handlerTimeoutMsByType: { "upload.delete": deletionTimeoutMs },
        shutdownGraceMs: 1,
        shutdownSettleMs: 1,
        handlers: {
          "email.password-reset": async () => undefined,
          "test.job": async ({ id }) => void started.push(id),
          // Storage takes the request and never answers.
          "upload.delete": ({ id }) => {
            started.push(id);
            return new Promise<void>(() => undefined);
          },
        },
      });
      try {
        await vi.waitFor(() =>
          expect(started.length).toBeGreaterThanOrEqual(4),
        );
        expect(started.slice(0, 4)).toEqual(first);
      } finally {
        controller.abort();
        await worker;
      }
    },
  );

  it("fills a freed slot while a slow job is still running", async () => {
    const controller = new AbortController();
    let releaseSlow!: () => void;
    const slowDone = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;
    let slowFinished = false;

    repository.claimOutboxJobs.mockImplementation(
      async (_prisma: PrismaClient, options: { limit: number }) => {
        const queue = [job("slow"), job("fast"), job("third")].filter(
          (candidate) => !started.includes(candidate.id),
        );
        return queue.slice(0, options.limit);
      },
    );

    const worker = runOutboxWorker({
      ...baseOptions,
      handlerTimeoutMs: 5_000,
      leaseMs: 10_000,
      signal: controller.signal,
      concurrency: 2,
      handlers: {
        "test.job": async (claimed) => {
          started.push(claimed.id);
          active += 1;
          maxActive = Math.max(maxActive, active);
          try {
            if (claimed.id === "slow") {
              await slowDone;
              slowFinished = true;
            }
          } finally {
            active -= 1;
          }
        },
      },
    });

    await vi.waitFor(() => expect(started).toContain("third"), {
      timeout: 1_000,
    });
    expect(slowFinished).toBe(false);
    expect(maxActive).toBeLessThanOrEqual(2);

    controller.abort();
    releaseSlow();
    await worker;
    expect(slowFinished).toBe(true);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(repository.completeOutboxJob).toHaveBeenCalledTimes(3);
  });

  it("waits for in-flight jobs before it resolves on abort", async () => {
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    repository.claimOutboxJobs.mockResolvedValueOnce([job("one")]);
    repository.claimOutboxJobs.mockResolvedValue([]);
    let resolved = false;
    const worker = runOutboxWorker({
      ...baseOptions,
      signal: controller.signal,
      concurrency: 2,
      handlers: { "test.job": () => gate },
    }).then(() => {
      resolved = true;
    });

    await vi.waitFor(() =>
      expect(repository.claimOutboxJobs).toHaveBeenCalled(),
    );
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resolved).toBe(false);
    release();
    await worker;
    expect(repository.completeOutboxJob).toHaveBeenCalledTimes(1);
  });
});

describe("outbox worker deferral", () => {
  it("defers a job without completing or failing it", async () => {
    const controller = new AbortController();
    const retryAt = new Date(Date.now() + 60_000);
    repository.claimOutboxJobs.mockResolvedValueOnce([job("deferred")]);
    repository.claimOutboxJobs.mockResolvedValue([]);
    repository.deferOutboxJob.mockImplementation(async () => {
      controller.abort();
      return true;
    });

    await runOutboxWorker({
      ...baseOptions,
      signal: controller.signal,
      handlers: {
        "test.job": async () => {
          throw new OutboxDeferError(retryAt, "busy");
        },
      },
    });

    expect(repository.deferOutboxJob).toHaveBeenCalledWith(
      prisma,
      "deferred",
      "worker-test",
      retryAt,
      "busy",
    );
    expect(repository.completeOutboxJob).not.toHaveBeenCalled();
    expect(repository.failOutboxJob).not.toHaveBeenCalled();
  });
});
