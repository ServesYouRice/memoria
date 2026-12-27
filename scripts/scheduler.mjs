import { createHeartbeat } from "./lib/heartbeat.mjs";

const baseUrl = process.env.SCHEDULER_BASE_URL || "http://app:3000";
const cronSecret = process.env.CRON_SECRET;
const intervalMs = Number(
  process.env.BOOKMARK_REFRESH_INTERVAL_MS || 15 * 60 * 1000,
);
// IMP-046: automatic version snapshots run on a shorter cadence than the
// maintenance sweep; the route deduplicates per five-minute bucket.
const versionIntervalMs = Number(
  process.env.VERSION_HISTORY_INTERVAL_MS || 5 * 60 * 1000,
);

// RUN-ME-3 (IMP-147): a failed call is retried soon instead of a full
// interval later, e.g. while the web pod is still starting.
const retryMs = Number(process.env.SCHEDULER_RETRY_MS || 30_000);

// One JSON object per line with the field names of src/lib/logger, which this
// plain script does not load: its memory limit is small.
function logError(msg, fields = {}) {
  console.error(
    JSON.stringify({
      level: "error",
      time: Date.now(),
      module: "scheduler",
      ...fields,
      msg,
    }),
  );
}

// Node would print an error that ends the process as plain text.
process.on("uncaughtException", (error) => {
  logError("Scheduler stopped", {
    error:
      error instanceof Error
        ? { name: error.name, message: error.message, stack: error.stack }
        : { message: String(error) },
  });
  process.exit(1);
});

if (!cronSecret) {
  throw new Error("CRON_SECRET is required for the scheduler");
}
if (!Number.isFinite(intervalMs) || intervalMs < 60_000) {
  throw new Error("BOOKMARK_REFRESH_INTERVAL_MS must be at least 60000");
}
if (!Number.isFinite(versionIntervalMs) || versionIntervalMs < 60_000) {
  throw new Error("VERSION_HISTORY_INTERVAL_MS must be at least 60000");
}
if (!Number.isFinite(retryMs) || retryMs < 1_000) {
  throw new Error("SCHEDULER_RETRY_MS must be at least 1000");
}

let stopping = false;
process.once("SIGTERM", () => {
  stopping = true;
});
process.once("SIGINT", () => {
  stopping = true;
});

const wait = (milliseconds) =>
  new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));

const tasks = [
  {
    paths: ["/api/cron/refresh-bookmarks", "/api/cron/maintenance"],
    everyMs: intervalMs,
    dueAt: 0,
  },
  {
    paths: ["/api/cron/version-history"],
    everyMs: versionIntervalMs,
    dueAt: 0,
  },
];

const beat = createHeartbeat((error) =>
  logError("The heartbeat file could not be written", {
    error: { message: error instanceof Error ? error.message : String(error) },
  }),
);

async function call(path) {
  // A call ends within 30 seconds, so the heartbeat is never older than that
  // while the scheduler works, also when every call fails.
  beat();
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: { authorization: `Bearer ${cronSecret}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      logError("Scheduled call failed", { path, status: response.status });
      return false;
    }
    return true;
  } catch (error) {
    logError("Scheduled call failed", {
      path,
      error: {
        message: error instanceof Error ? error.message : "unknown error",
        // fetch keeps the reason, such as ECONNREFUSED, on the cause.
        code: error?.cause?.code,
      },
    });
    return false;
  }
}

while (!stopping) {
  beat();
  const now = Date.now();
  for (const task of tasks) {
    if (task.dueAt > now) continue;
    let failed = false;
    for (const path of task.paths) {
      if (!(await call(path))) failed = true;
    }
    // Every cron route is safe to run twice, so retrying the whole task is fine.
    task.dueAt =
      Date.now() + (failed ? Math.min(retryMs, task.everyMs) : task.everyMs);
  }
  const nextDueAt = Math.min(...tasks.map((task) => task.dueAt));
  // Wake at least every second so a stop signal is noticed promptly.
  await wait(Math.min(1_000, Math.max(0, nextDueAt - Date.now())));
}
