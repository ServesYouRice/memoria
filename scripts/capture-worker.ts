import "../src/lib/env";
import { shutdownTelemetry, startTelemetry } from "../src/lib/telemetry/otel";
import { prisma } from "../src/lib/db";
import { runOutboxWorker } from "../src/lib/outbox/worker";
import { createLogger } from "../src/lib/logger";
import { createHeartbeat } from "./lib/heartbeat.mjs";
import {
  PAGE_CAPTURE_JOB,
  PAGE_CAPTURE_TIMEOUT_MS,
  createPageCaptureHandler,
  pageCaptureEnabled,
} from "../src/lib/services/page-capture";

// IMP-110: the optional page-capture worker. It runs a headless browser, so
// it is its own process (compose profile `capture`) and claims only
// `link.capture` jobs; the normal outbox worker never starts a browser.
if (!pageCaptureEnabled()) {
  throw new Error(
    "Page capture is off. Set PAGE_CAPTURE=true to run the capture worker.",
  );
}

// IMP-151: OTLP traces and metrics, off unless an endpoint is set.
await startTelemetry("memoria-capture");

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());

const logger = createLogger("capture-worker");

await runOutboxWorker({
  prisma,
  handlers: { [PAGE_CAPTURE_JOB]: createPageCaptureHandler(prisma) },
  signal: controller.signal,
  leaseMs: Number(process.env.OUTBOX_LEASE_MS || 180_000),
  handlerTimeoutMs: PAGE_CAPTURE_TIMEOUT_MS,
  // One page at a time: a browser is the heaviest thing Memoria runs.
  concurrency: Number(process.env.CAPTURE_CONCURRENCY || 1),
  onProgress: createHeartbeat((error) =>
    logger.error({ error }, "The heartbeat file could not be written"),
  ),
});
await prisma.$disconnect();
await shutdownTelemetry();
