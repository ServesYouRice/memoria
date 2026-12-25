/**
 * The health check of the processes without an HTTP endpoint: the scripts
 * around `scripts/lib/heartbeat.mjs`, and the containers that use them.
 */
import { spawnSync } from "child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

const folder = mkdtempSync(join(tmpdir(), "memoria-heartbeat-"));
const file = join(folder, "heartbeat");

afterAll(() => rmSync(folder, { recursive: true, force: true }));
beforeEach(() => rmSync(file, { force: true }));

function check(...args: string[]) {
  return spawnSync("sh", ["scripts/check-heartbeat.sh", ...args], {
    env: { ...process.env, HEARTBEAT_FILE: file },
    encoding: "utf8",
  });
}

function beatSecondsAgo(seconds: number) {
  writeFileSync(file, "");
  const at = new Date(Date.now() - seconds * 1_000);
  utimesSync(file, at, at);
}

describe("check-heartbeat.sh", () => {
  it("fails before the first heartbeat", () => {
    const result = check();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No heartbeat yet");
  });

  it("passes on a recent heartbeat and fails on an old one", () => {
    beatSecondsAgo(100);
    expect(check().status).toBe(0);
    beatSecondsAgo(130);
    const result = check();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No progress for");
  });

  it("takes the limit in seconds", () => {
    beatSecondsAgo(100);
    expect(check("60").status).toBe(1);
    expect(check("300").status).toBe(0);
  });
});

describe("compose files", () => {
  it.each(["docker-compose.yml", "docker-compose.small.yml"])(
    "%s checks the heartbeat of the scheduler and the worker",
    (name) => {
      const content = readFileSync(name, "utf8");
      for (const service of ["scheduler", "outbox-worker"]) {
        const start = content.indexOf(`\n  ${service}:\n`) + 1;
        const rest = content.slice(start + 3);
        const end = rest.search(/\n {2}[a-z][a-z0-9-]*:\n/);
        const block = rest.slice(0, end);
        expect(block).toContain("scripts/check-heartbeat.sh");
        // The root file system is read-only, so the file needs a /tmp.
        expect(block).toMatch(/tmpfs:\n\s+- \/tmp/);
      }
    },
  );
});
