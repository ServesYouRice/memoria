import { createLogger } from "@/lib/logger";

/** A stopping worker is gone after this, whatever still holds it. */
export const WORKER_STOP_DEADLINE_MS = 15_000;

/**
 * Aborts the returned signal on SIGTERM or SIGINT and starts the deadline for
 * the whole stop. The worker calls `process.exit` itself when it is done, so a
 * connection somebody opened late cannot keep it alive.
 */
export function stopSignal(worker: string): AbortSignal {
  const logger = createLogger(worker);
  const controller = new AbortController();
  const stop = (signal: NodeJS.Signals) => {
    if (controller.signal.aborted) return;
    logger.info({ signal }, "Worker stopping");
    setTimeout(() => {
      logger.error("Worker stop deadline exceeded");
      process.exit(1);
    }, WORKER_STOP_DEADLINE_MS);
    controller.abort();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  return controller.signal;
}
