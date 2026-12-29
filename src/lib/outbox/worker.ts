import { nanoid } from "nanoid";
import type { PrismaClient } from "@/generated/prisma/client";
import { createLogger } from "@/lib/logger";
import {
  claimOutboxJobs,
  completeOutboxJob,
  deferOutboxJob,
  failOutboxJob,
  renewOutboxLease,
} from "./repository";
import {
  OutboxDeferError,
  OutboxShutdownError,
  type OutboxHandlers,
} from "./types";
import { incrementOperationalCounter } from "@/lib/operations/runtime-metrics";
import { withSpan } from "@/lib/telemetry/tracing";
import { outboxJobClass } from "./job-class";

const logger = createLogger("outbox-worker");

/** How long after its deadline a job may take to record its result. */
const JOB_OVERDUE_GRACE_MS = 60_000;

/** How long jobs in hand may still finish once the worker is told to stop. */
const SHUTDOWN_GRACE_MS = 5_000;
/** How long an aborted handler may then clean up before it is left behind. */
const SHUTDOWN_SETTLE_MS = 3_000;
/**
 * A handler left behind runs until the process ends, so its job waits this
 * long before another worker may take it. Longer than WORKER_STOP_DEADLINE_MS.
 */
const SHUTDOWN_RETRY_DELAY_MS = 20_000;

export class OutboxHandlerTimeoutError extends Error {
  readonly retryable = true;

  constructor(timeoutMs: number) {
    super(`Outbox handler exceeded its ${timeoutMs}ms deadline`);
    this.name = "OutboxHandlerTimeoutError";
  }
}

export class OutboxLeaseLostError extends Error {
  readonly retryable = true;

  constructor() {
    super("Outbox job lease ownership was lost");
    this.name = "OutboxLeaseLostError";
  }
}

async function waitForNextPoll(signal: AbortSignal, pollMs: number) {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, pollMs);
    signal.addEventListener("abort", done, { once: true });
  });
}

export async function runOutboxWorker(options: {
  prisma: PrismaClient;
  handlers: OutboxHandlers;
  signal: AbortSignal;
  pollMs?: number;
  batchSize?: number;
  leaseMs?: number;
  handlerTimeoutMs?: number;
  handlerTimeoutMsByType?: Record<string, number>;
  concurrency?: number;
  owner?: string;
  shutdownGraceMs?: number;
  shutdownSettleMs?: number;
  /**
   * Called while the worker makes progress: on every turn of the loop, unless
   * a job holds its slot long after its deadline. A failed claim counts as
   * progress, since a restart does not bring a database back.
   */
  onProgress?: () => void;
}) {
  const owner = options.owner || `worker-${nanoid(10)}`;
  const pollMs = options.pollMs || 1000;
  const leaseMs = options.leaseMs || 30_000;
  const handlerTimeoutMs = options.handlerTimeoutMs || 15_000;
  const types = Object.keys(options.handlers);
  const urgentTypes = types.filter(
    (type) => outboxJobClass(type) === "urgentMail",
  );
  const backgroundTypes = types.filter(
    (type) => outboxJobClass(type) === "background",
  );
  const mixed = urgentTypes.length > 0 && backgroundTypes.length > 0;
  // A mixed worker needs one slot per class, even in a one-slot profile.
  const concurrency = Math.max(mixed ? 2 : 1, options.concurrency || 4);
  const capacities = {
    urgentMail: urgentTypes.length ? (mixed ? 1 : concurrency) : 0,
    background: backgroundTypes.length
      ? mixed
        ? concurrency - 1
        : concurrency
      : 0,
  };
  const running = { urgentMail: 0, background: 0 };
  const claimLimit = Math.min(
    Math.max(1, options.batchSize || concurrency),
    concurrency,
  );

  if (leaseMs <= handlerTimeoutMs) {
    throw new Error("Outbox lease must be longer than the handler deadline");
  }

  const controllers = new Set<AbortController>();
  const processJob = async (
    job: Awaited<ReturnType<typeof claimOutboxJobs>>[number],
  ) => {
    const controller = new AbortController();
    controllers.add(controller);
    let settled = false;
    const jobTimeoutMs =
      options.handlerTimeoutMsByType?.[job.type] || handlerTimeoutMs;
    const deadlineAt = new Date(Date.now() + jobTimeoutMs);
    let leaseLost = false;
    let renewalInFlight: Promise<void> | null = null;
    const timeout = setTimeout(() => {
      incrementOperationalCounter("outbox_handler_timeouts_total");
      controller.abort(new OutboxHandlerTimeoutError(jobTimeoutMs));
    }, jobTimeoutMs);
    timeout.unref?.();

    const renewal = setInterval(
      () => {
        if (renewalInFlight || leaseLost || controller.signal.aborted) return;
        renewalInFlight = renewOutboxLease(
          options.prisma,
          job.id,
          owner,
          leaseMs,
        )
          .then((renewed) => {
            if (renewed) return;
            leaseLost = true;
            incrementOperationalCounter("outbox_lease_lost_total");
            controller.abort(new OutboxLeaseLostError());
          })
          .catch(() => {
            leaseLost = true;
            incrementOperationalCounter("outbox_lease_lost_total");
            controller.abort(new OutboxLeaseLostError());
          })
          .finally(() => {
            renewalInFlight = null;
          });
      },
      Math.max(250, Math.floor(leaseMs / 3)),
    );
    renewal.unref?.();

    const aborted = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => {
          const { reason } = controller.signal;
          if (reason instanceof OutboxShutdownError) {
            // Its own outcome counts for a moment longer: it may finish, or
            // clean up what it had started.
            setTimeout(
              () => reject(reason),
              options.shutdownSettleMs ?? SHUTDOWN_SETTLE_MS,
            ).unref();
            return;
          }
          reject(
            reason instanceof Error
              ? reason
              : new Error("Outbox handler aborted"),
          );
        },
        { once: true },
      );
    });

    try {
      await Promise.race([
        (async () => {
          try {
            await options.handlers[job.type]!(job, {
              signal: controller.signal,
              deliveryId: job.id,
              deadlineAt,
            });
          } finally {
            settled = true;
          }
        })(),
        aborted,
      ]);
      clearTimeout(timeout);
      clearInterval(renewal);
      await renewalInFlight;
      if (leaseLost) return;
      const completed = await completeOutboxJob(options.prisma, job.id, owner);
      if (!completed) {
        incrementOperationalCounter("outbox_lease_lost_total");
        logger.warn(
          { jobId: job.id, type: job.type, owner },
          "Outbox completion lost lease ownership",
        );
        return;
      }
      logger.info(
        { jobId: job.id, type: job.type, attempts: job.attempts },
        "Outbox job completed",
      );
    } catch (error) {
      clearInterval(renewal);
      await renewalInFlight;
      if (leaseLost || error instanceof OutboxLeaseLostError) {
        logger.warn(
          { jobId: job.id, type: job.type, owner },
          "Outbox handler stopped after lease loss",
        );
        return;
      }
      if (error instanceof OutboxDeferError) {
        const deferred = await deferOutboxJob(
          options.prisma,
          job.id,
          owner,
          error.retryAt,
          error.reason,
        );
        if (!deferred) {
          incrementOperationalCounter("outbox_lease_lost_total");
          logger.warn(
            { jobId: job.id, type: job.type, owner },
            "Outbox deferral could not update a job no longer owned",
          );
          return;
        }
        logger.info(
          { jobId: job.id, type: job.type, retryAt: error.retryAt },
          "Outbox job deferred",
        );
        return;
      }
      if (controller.signal.reason instanceof OutboxShutdownError) {
        const returned = await deferOutboxJob(
          options.prisma,
          job.id,
          owner,
          new Date(Date.now() + (settled ? 0 : SHUTDOWN_RETRY_DELAY_MS)),
          controller.signal.reason.message,
        );
        logger.info(
          { jobId: job.id, type: job.type, returned },
          "Outbox job handed back by a stopping worker",
        );
        return;
      }
      const failed = await failOutboxJob(options.prisma, job, owner, error);
      if (!failed) {
        incrementOperationalCounter("outbox_lease_lost_total");
        logger.warn(
          { jobId: job.id, type: job.type, owner },
          "Outbox failure could not update a job no longer owned",
        );
        return;
      }
      logger.warn(
        { jobId: job.id, type: job.type, attempts: job.attempts, error },
        "Outbox job failed",
      );
    } finally {
      clearTimeout(timeout);
      clearInterval(renewal);
      controllers.delete(controller);
    }
  };

  type ClaimedJob = Awaited<ReturnType<typeof claimOutboxJobs>>[number];
  const inFlight = new Set<Promise<void>>();
  /** When each running job counts as stuck. */
  const overdueAt = new Map<Promise<void>, number>();
  const reportProgress = () => {
    const now = Date.now();
    for (const at of overdueAt.values()) if (now > at) return;
    options.onProgress?.();
  };
  const start = (job: ClaimedJob) => {
    const jobClass = outboxJobClass(job.type);
    running[jobClass] += 1;
    // A failed state write (complete/fail) must never end the worker: the
    // job keeps its lease until it expires, and normal reclaim retries it.
    const run: Promise<void> = withSpan(
      "outbox.job",
      {
        "memoria.outbox.job_type": job.type,
        "memoria.outbox.attempts": job.attempts,
      },
      () => processJob(job),
    )
      .catch((error: unknown) => {
        incrementOperationalCounter("outbox_poll_failures_total");
        logger.error(
          { jobId: job.id, type: job.type, owner, error },
          "Outbox job state could not be recorded",
        );
      })
      .finally(() => {
        inFlight.delete(run);
        overdueAt.delete(run);
        running[jobClass] -= 1;
      });
    inFlight.add(run);
    overdueAt.set(
      run,
      Date.now() +
        (options.handlerTimeoutMsByType?.[job.type] || handlerTimeoutMs) +
        JOB_OVERDUE_GRACE_MS,
    );
  };

  // Claim into free slots as soon as any job finishes, instead of waiting
  // for a whole batch, so one slow job never leaves the other slots idle.
  while (!options.signal.aborted) {
    reportProgress();
    const free = concurrency - inFlight.size;
    if (free <= 0) {
      // Wake at the poll interval too, so long jobs in every slot still
      // count as progress.
      await Promise.race([
        waitForNextPoll(options.signal, pollMs),
        ...inFlight,
      ]);
      continue;
    }

    const jobs: ClaimedJob[] = [];
    try {
      for (const [jobClass, classTypes] of [
        ["urgentMail", urgentTypes],
        ["background", backgroundTypes],
      ] as const) {
        if (options.signal.aborted) break;
        const available = capacities[jobClass] - running[jobClass];
        if (available <= 0) continue;
        const claimed = await claimOutboxJobs(options.prisma, {
          owner,
          limit: Math.min(claimLimit, available),
          leaseMs,
          types: [...classTypes],
        });
        // Start immediately: a later class's claim can fail after this lease.
        for (const job of claimed) start(job);
        jobs.push(...claimed);
      }
    } catch (error) {
      incrementOperationalCounter("outbox_poll_failures_total");
      logger.warn({ error, owner }, "Outbox claim failed");
      await waitForNextPoll(options.signal, pollMs);
      continue;
    }

    if (jobs.length < free) {
      // The queue is drained for now: poll again later, or sooner when a
      // running job frees its slot.
      await Promise.race([
        waitForNextPoll(options.signal, pollMs),
        ...inFlight,
      ]);
    }
  }

  const grace = setTimeout(() => {
    for (const controller of controllers) {
      controller.abort(new OutboxShutdownError());
    }
  }, options.shutdownGraceMs ?? SHUTDOWN_GRACE_MS);
  await Promise.allSettled([...inFlight]);
  clearTimeout(grace);
}
