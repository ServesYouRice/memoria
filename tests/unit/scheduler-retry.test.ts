/**
 * IMP-147 (handbook RUN-ME-3): the scheduler retries a failed cron call within
 * SCHEDULER_RETRY_MS instead of waiting a full interval.
 */
import { spawn, type ChildProcess } from "child_process";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { mkdtempSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

let server: Server | undefined;
let child: ChildProcess | undefined;
const folder = mkdtempSync(join(tmpdir(), "memoria-scheduler-"));
const heartbeat = join(folder, "heartbeat");

afterAll(() => rmSync(folder, { recursive: true, force: true }));

afterEach(async () => {
  rmSync(heartbeat, { force: true });
  child?.kill("SIGKILL");
  child = undefined;
  await new Promise<void>((resolve) =>
    server ? server.close(() => resolve()) : resolve(),
  );
  server = undefined;
});

async function startCronStub(failFirst: number) {
  const calls: { path: string; at: number }[] = [];
  server = createServer((req, res) => {
    calls.push({ path: req.url ?? "", at: Date.now() });
    const failing =
      calls.filter((call) => call.path === "/api/cron/version-history")
        .length <= failFirst;
    res.statusCode =
      req.url === "/api/cron/version-history" && failing ? 503 : 200;
    res.end();
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { calls, baseUrl: `http://127.0.0.1:${port}` };
}

function startScheduler(env: Record<string, string>) {
  child = spawn(
    process.execPath,
    [join(process.cwd(), "scripts/scheduler.mjs")],
    {
      env: {
        ...process.env,
        CRON_SECRET: "test-secret",
        HEARTBEAT_FILE: heartbeat,
        ...env,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  const errors = { text: "" };
  child.stderr!.on("data", (chunk) => (errors.text += chunk));
  /** Every line written to stderr; fails on a line that is not JSON. */
  return () =>
    errors.text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("scheduler retry", () => {
  it("retries a failed call after SCHEDULER_RETRY_MS, not a full interval", async () => {
    const { calls, baseUrl } = await startCronStub(1);
    startScheduler({ SCHEDULER_BASE_URL: baseUrl, SCHEDULER_RETRY_MS: "1000" });
    await expect
      .poll(
        () =>
          calls.filter((call) => call.path === "/api/cron/version-history")
            .length,
        { timeout: 8_000, interval: 100 },
      )
      .toBeGreaterThanOrEqual(2);
    const version = calls.filter(
      (call) => call.path === "/api/cron/version-history",
    );
    expect(version[1]!.at - version[0]!.at).toBeLessThan(5_000);
    // The healthy task is not retried early: its interval is 15 minutes.
    expect(
      calls.filter((call) => call.path === "/api/cron/maintenance"),
    ).toHaveLength(1);
  }, 15_000);

  it("refuses a retry delay under one second", async () => {
    const errors = startScheduler({ SCHEDULER_RETRY_MS: "10" });
    const code = await new Promise<number | null>((resolve) =>
      child!.once("close", resolve),
    );
    expect(code).toBe(1);
    expect(errors()).toEqual([
      expect.objectContaining({
        level: "error",
        module: "scheduler",
        msg: "Scheduler stopped",
        error: expect.objectContaining({
          message: "SCHEDULER_RETRY_MS must be at least 1000",
        }),
      }),
    ]);
  });
});

describe("scheduler errors and heartbeat", () => {
  it("writes a failed call as one JSON line", async () => {
    const { baseUrl } = await startCronStub(100);
    const errors = startScheduler({ SCHEDULER_BASE_URL: baseUrl });
    await expect
      .poll(() => errors().length, { timeout: 8_000 })
      .toBeGreaterThan(0);
    expect(errors()[0]).toMatchObject({
      level: "error",
      time: expect.any(Number),
      module: "scheduler",
      msg: "Scheduled call failed",
      path: "/api/cron/version-history",
      status: 503,
    });
  }, 15_000);

  it("keeps the heartbeat fresh while the app is unreachable", async () => {
    // Port 9 (discard) refuses the connection.
    const errors = startScheduler({ SCHEDULER_BASE_URL: "http://127.0.0.1:9" });
    await expect
      .poll(() => errors().length, { timeout: 8_000 })
      .toBeGreaterThanOrEqual(3);
    const first = statSync(heartbeat).mtimeMs;
    await expect
      .poll(() => statSync(heartbeat).mtimeMs, { timeout: 8_000 })
      .toBeGreaterThan(first);
  }, 20_000);

  it("goes on working when the heartbeat file cannot be written", async () => {
    const { calls, baseUrl } = await startCronStub(0);
    const errors = startScheduler({
      SCHEDULER_BASE_URL: baseUrl,
      HEARTBEAT_FILE: join(folder, "missing", "heartbeat"),
    });
    await expect.poll(() => calls.length, { timeout: 8_000 }).toBe(3);
    expect(errors()).toEqual([
      expect.objectContaining({
        msg: "The heartbeat file could not be written",
      }),
    ]);
  }, 15_000);
});
