import type { OutboxJob, PrismaClient } from "@/generated/prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const repository = vi.hoisted(() => ({
  claimOutboxJobs: vi.fn(),
  completeOutboxJob: vi.fn(),
  deferOutboxJob: vi.fn(),
  failOutboxJob: vi.fn(),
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

import { WORKER_STOP_DEADLINE_MS } from "@/lib/operations/worker-stop";
import { OutboxShutdownError, isLastAttempt } from "@/lib/outbox/types";
import {
  OutboxHandlerTimeoutError,
  runOutboxWorker,
} from "@/lib/outbox/worker";

function job(id = "job-1"): OutboxJob {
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
  // The real claim always returns an array; an empty queue is the default.
  repository.claimOutboxJobs.mockResolvedValue([]);
  repository.completeOutboxJob.mockReset();
  repository.failOutboxJob.mockReset();
  repository.renewOutboxLease.mockReset();
  repository.completeOutboxJob.mockResolvedValue(true);
  repository.failOutboxJob.mockResolvedValue(true);
  repository.deferOutboxJob.mockReset();
  repository.deferOutboxJob.mockResolvedValue(true);
  repository.renewOutboxLease.mockResolvedValue(true);
});

describe("outbox worker resilience", () => {
  it("aborts a hung handler at its deadline and safely fails the owned job", async () => {
    const controller = new AbortController();
    repository.claimOutboxJobs.mockResolvedValueOnce([job()]);
    repository.failOutboxJob.mockImplementation(async () => {
      controller.abort();
      return true;
    });
    let handlerSignal: AbortSignal | undefined;

    await runOutboxWorker({
      prisma,
      handlers: {
        "test.job": async (_job, context) => {
          handlerSignal = context?.signal;
          await new Promise<void>(() => undefined);
        },
      },
      signal: controller.signal,
      owner: "worker-test",
      handlerTimeoutMs: 10,
      leaseMs: 1_000,
      pollMs: 1,
    });

    expect(handlerSignal?.aborted).toBe(true);
    expect(repository.failOutboxJob).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ id: "job-1" }),
      "worker-test",
      expect.any(OutboxHandlerTimeoutError),
    );
    expect(incrementOperationalCounter).toHaveBeenCalledWith(
      "outbox_handler_timeouts_total",
    );
  });

  it("renews ownership while a bounded handler is still running", async () => {
    const controller = new AbortController();
    repository.claimOutboxJobs.mockResolvedValueOnce([job()]);
    repository.claimOutboxJobs.mockImplementationOnce(async () => {
      controller.abort();
      return [];
    });

    await runOutboxWorker({
      prisma,
      handlers: {
        "test.job": async () => {
          await new Promise((resolve) => setTimeout(resolve, 325));
        },
      },
      signal: controller.signal,
      owner: "worker-test",
      handlerTimeoutMs: 600,
      leaseMs: 900,
      pollMs: 1,
    });

    expect(repository.renewOutboxLease).toHaveBeenCalledWith(
      prisma,
      "job-1",
      "worker-test",
      900,
    );
    expect(repository.completeOutboxJob).toHaveBeenCalledTimes(1);
  });

  it("does not complete or fail a job after lease ownership is lost", async () => {
    const controller = new AbortController();
    repository.claimOutboxJobs.mockResolvedValueOnce([job()]);
    repository.claimOutboxJobs.mockImplementationOnce(async () => {
      controller.abort();
      return [];
    });
    repository.renewOutboxLease.mockResolvedValue(false);

    await runOutboxWorker({
      prisma,
      handlers: {
        "test.job": async () => {
          await new Promise<void>(() => undefined);
        },
      },
      signal: controller.signal,
      owner: "worker-test",
      handlerTimeoutMs: 600,
      leaseMs: 900,
      pollMs: 1,
    });

    expect(repository.completeOutboxJob).not.toHaveBeenCalled();
    expect(repository.failOutboxJob).not.toHaveBeenCalled();
    expect(incrementOperationalCounter).toHaveBeenCalledWith(
      "outbox_lease_lost_total",
    );
  });

  it("bounds each claim to concurrency and drains claimed work on shutdown", async () => {
    const controller = new AbortController();
    const claimed = [job("job-1"), job("job-2"), job("job-3")];
    repository.claimOutboxJobs.mockImplementationOnce(
      async (_prisma: PrismaClient, options: { limit: number }) =>
        claimed.slice(0, options.limit),
    );
    repository.claimOutboxJobs.mockImplementationOnce(async () => {
      controller.abort();
      return [];
    });
    let active = 0;
    let maxActive = 0;

    await runOutboxWorker({
      prisma,
      handlers: {
        "test.job": async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          controller.abort();
          await new Promise((resolve) => setTimeout(resolve, 15));
          active -= 1;
        },
      },
      signal: controller.signal,
      owner: "worker-test",
      handlerTimeoutMs: 100,
      leaseMs: 1_000,
      concurrency: 2,
      batchSize: 20,
      pollMs: 1,
    });

    expect(repository.claimOutboxJobs).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ limit: 2 }),
    );
    expect(maxActive).toBe(2);
    expect(repository.completeOutboxJob).toHaveBeenCalledTimes(2);
  });

  describe("told to stop with a job in hand", () => {
    const stopWith = async (
      handler: (signal: AbortSignal) => Promise<void>,
      claimed = job(),
    ) => {
      const controller = new AbortController();
      repository.claimOutboxJobs.mockResolvedValueOnce([claimed]);
      await runOutboxWorker({
        prisma,
        handlers: {
          "test.job": (_job, context) => {
            controller.abort();
            return handler(context!.signal);
          },
        },
        signal: controller.signal,
        owner: "worker-test",
        handlerTimeoutMs: 60_000,
        leaseMs: 90_000,
        shutdownGraceMs: 20,
        shutdownSettleMs: 20,
        pollMs: 1,
      });
    };
    const aborted = (signal: AbortSignal) =>
      new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );

    it("hands a job back at once when its handler stops", async () => {
      const before = Date.now();
      await stopWith(async (signal) => {
        await aborted(signal);
        signal.throwIfAborted();
      });
      expect(repository.failOutboxJob).not.toHaveBeenCalled();
      const [, id, owner, retryAt] = repository.deferOutboxJob.mock.calls[0]!;
      expect([id, owner]).toEqual(["job-1", "worker-test"]);
      expect(retryAt.getTime() - before).toBeLessThan(5_000);
    });

    it("keeps the job's old turn, and warns when it comes back again", async () => {
      const nextRunAt = new Date(Date.now() - 600_000);
      let lastError: string | null = null;
      for (const inARow of [1, 2, 3]) {
        await stopWith(
          async (signal) => {
            await aborted(signal);
            signal.throwIfAborted();
          },
          { ...job(), nextRunAt, lastError },
        );
        const [, , , retryAt, reason] =
          repository.deferOutboxJob.mock.calls.at(-1)!;
        expect(retryAt).toEqual(nextRunAt);
        expect(log.warn).toHaveBeenCalledTimes(inARow - 1);
        lastError = reason;
      }
      expect(log.warn).toHaveBeenLastCalledWith(
        expect.objectContaining({ jobId: "job-1", inARow: 3 }),
        "Outbox job handed back by a stopping worker",
      );
    });

    it("gives a mail longer than other jobs, inside the stop deadline", async () => {
      vi.useFakeTimers();
      try {
        const controller = new AbortController();
        const other = { ...job("other"), type: "test.job" };
        const mail = { ...job("mail"), type: "email.share-invitation" };
        repository.claimOutboxJobs.mockResolvedValueOnce([other, mail]);
        const started = Date.now();
        const handedBack: Record<string, number> = {};
        repository.deferOutboxJob.mockImplementation(async (_db, id) => {
          handedBack[id] = Date.now() - started;
          return true;
        });
        const stuck = () => new Promise<void>(() => undefined);
        const worker = runOutboxWorker({
          prisma,
          handlers: { "test.job": stuck, "email.share-invitation": stuck },
          signal: controller.signal,
          owner: "worker-test",
          handlerTimeoutMs: 60_000,
          leaseMs: 90_000,
        });
        await vi.advanceTimersByTimeAsync(0);
        controller.abort();
        await vi.advanceTimersByTimeAsync(WORKER_STOP_DEADLINE_MS);
        await worker;
        expect(handedBack.mail).toBeGreaterThan(handedBack.other!);
        // Leaves the time to flush telemetry and close connections.
        expect(handedBack.mail).toBeLessThanOrEqual(
          WORKER_STOP_DEADLINE_MS - 5_000,
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps others off the job while its handler may still run", async () => {
      const before = Date.now();
      await stopWith(() => new Promise<void>(() => undefined));
      const [, , , retryAt] = repository.deferOutboxJob.mock.calls[0]!;
      expect(retryAt.getTime() - before).toBeGreaterThan(
        WORKER_STOP_DEADLINE_MS,
      );
    });

    it("completes a job whose handler finishes in spite of the abort", async () => {
      await stopWith(aborted);
      expect(repository.completeOutboxJob).toHaveBeenCalledTimes(1);
      expect(repository.deferOutboxJob).not.toHaveBeenCalled();
    });

    it("does not count as the last attempt", () => {
      const last = { attempts: 3, maxAttempts: 3 };
      expect(isLastAttempt(last, AbortSignal.abort(new Error("late")))).toBe(
        true,
      );
      expect(
        isLastAttempt(last, AbortSignal.abort(new OutboxShutdownError())),
      ).toBe(false);
    });
  });

  it("survives a claim failure and records it before retrying", async () => {
    const controller = new AbortController();
    repository.claimOutboxJobs.mockRejectedValueOnce(new Error("db down"));
    repository.claimOutboxJobs.mockImplementationOnce(async () => {
      controller.abort();
      return [];
    });

    await runOutboxWorker({
      prisma,
      handlers: { "test.job": vi.fn() },
      signal: controller.signal,
      owner: "worker-test",
      handlerTimeoutMs: 100,
      leaseMs: 1_000,
      pollMs: 1,
    });

    expect(repository.claimOutboxJobs).toHaveBeenCalledTimes(2);
    expect(incrementOperationalCounter).toHaveBeenCalledWith(
      "outbox_poll_failures_total",
    );
  });

  it("reports progress while long jobs fill every slot, until one is stuck past its deadline", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      repository.claimOutboxJobs.mockResolvedValueOnce([job()]);
      // The handler ends at its deadline, but recording that never returns.
      repository.failOutboxJob.mockReturnValue(new Promise(() => undefined));
      const onProgress = vi.fn();
      void runOutboxWorker({
        prisma,
        handlers: { "test.job": () => new Promise<void>(() => undefined) },
        signal: controller.signal,
        owner: "worker-test",
        handlerTimeoutMs: 10_000,
        leaseMs: 30_000,
        concurrency: 1,
        onProgress,
      });

      await vi.advanceTimersByTimeAsync(9_000);
      expect(onProgress.mock.calls.length).toBeGreaterThanOrEqual(9);

      await vi.advanceTimersByTimeAsync(65_000);
      onProgress.mockClear();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onProgress).not.toHaveBeenCalled();
      controller.abort();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports no progress while a claim hangs, and does while claims fail", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const onProgress = vi.fn();
      repository.claimOutboxJobs.mockRejectedValue(new Error("db down"));
      void runOutboxWorker({
        prisma,
        handlers: { "test.job": vi.fn() },
        signal: controller.signal,
        owner: "worker-test",
        onProgress,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(onProgress.mock.calls.length).toBeGreaterThanOrEqual(5);

      repository.claimOutboxJobs.mockReturnValue(new Promise(() => undefined));
      await vi.advanceTimersByTimeAsync(2_000);
      onProgress.mockClear();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(onProgress).not.toHaveBeenCalled();
      controller.abort();
    } finally {
      vi.useRealTimers();
    }
  });
});
