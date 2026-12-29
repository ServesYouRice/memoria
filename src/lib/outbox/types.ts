import type { OutboxJob } from "@/generated/prisma/client";

/**
 * Thrown by a handler that cannot run yet: the worker puts the job back to
 * PENDING until `retryAt` without consuming an attempt.
 */
export class OutboxDeferError extends Error {
  readonly retryable = true;

  constructor(
    readonly retryAt: Date,
    readonly reason = "Deferred by its handler",
  ) {
    super(`Outbox job deferred until ${retryAt.toISOString()}: ${reason}`);
    this.name = "OutboxDeferError";
  }
}

/**
 * Aborts a handler whose worker was told to stop. The job goes back to the
 * queue with its attempt, so this is never a job's last chance.
 */
export class OutboxShutdownError extends Error {
  readonly retryable = true;

  constructor() {
    super("The outbox worker is stopping");
    this.name = "OutboxShutdownError";
  }
}

/**
 * The signal for work that cannot be called back, such as a mail its server
 * may have accepted already: a stopping worker does not abort it, so the
 * worker waits for the real outcome. Throws when it is too late to begin.
 */
export function signalOnceBegun(signal: AbortSignal): AbortSignal {
  signal.throwIfAborted();
  const controller = new AbortController();
  signal.addEventListener(
    "abort",
    () => {
      if (signal.reason instanceof OutboxShutdownError) return;
      controller.abort(signal.reason);
    },
    { once: true },
  );
  return controller.signal;
}

/** Whether a failure now is the job's last; a stopping worker returns it. */
export function isLastAttempt(
  job: Pick<OutboxJob, "attempts" | "maxAttempts">,
  signal?: AbortSignal,
): boolean {
  return (
    job.attempts >= job.maxAttempts &&
    !(signal?.reason instanceof OutboxShutdownError)
  );
}

export interface OutboxHandlerContext {
  signal: AbortSignal;
  deliveryId: string;
  deadlineAt: Date;
}

export type OutboxHandler = (
  job: OutboxJob,
  context?: OutboxHandlerContext,
) => Promise<void>;
export type OutboxHandlers = Record<string, OutboxHandler>;

export interface EnqueueOutboxInput {
  type: string;
  payload: Record<string, unknown>;
  dedupeKey?: string;
  maxAttempts?: number;
  nextRunAt?: Date;
}
