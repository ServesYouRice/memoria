/**
 * A migration that fails halfway, with the old and the new release running.
 *
 * The old release (the stack's web process) keeps writing while the new
 * release starts beside it with one more migration. That migration fails
 * twice: first between BEGIN and COMMIT, then without them, which leaves the
 * statements before the failure in place.
 * The operator then follows DEPLOYMENT.md to finish it. Must hold: the old
 * release never stops taking writes, the new one gets no traffic until its
 * migration is finished, and afterwards both work on the same data.
 */
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectRoot } from "../lib/runtime.mjs";
import {
  APP_DIRECT_URL,
  NEXT_APP_URL,
  NEXT_IMAGE,
  api,
  compose,
  composeFileWith,
  createCanvas,
  createUser,
  noteBody,
  sleep,
  statusOf,
  until,
  type Finding,
} from "./stack";

const NAME = "29990101000000_drill_unfinished";
const IN_A_TRANSACTION = `
BEGIN;
ALTER TABLE "Canvas" ADD COLUMN "drillNote" TEXT;
CREATE TABLE "Drill" ("id" TEXT PRIMARY KEY);
SELECT 1 / 0;
COMMIT;
`;
/** As Prisma writes them: every statement is on its own. */
const PLAIN = `
ALTER TABLE "Canvas" ADD COLUMN "drillNote" TEXT;
CREATE TABLE "Drill" ("id" TEXT PRIMARY KEY);
SELECT 1 / 0;
`;
const REPAIRED = `
ALTER TABLE "Canvas" ADD COLUMN IF NOT EXISTS "drillNote" TEXT;
CREATE TABLE IF NOT EXISTS "Drill" ("id" TEXT PRIMARY KEY);
`;

export async function migrationDrill(): Promise<Finding[]> {
  const { prisma } = await import("@/lib/db");
  const directory = mkdtempSync(join(tmpdir(), "memoria-drill-migrations-"));
  cpSync(join(projectRoot, "prisma", "migrations"), directory, {
    recursive: true,
  });
  // The image's own user reads it, and a temporary directory is private.
  chmodSync(directory, 0o755);
  mkdirSync(join(directory, NAME));
  const write = (sql: string) =>
    writeFileSync(join(directory, NAME, "migration.sql"), sql);
  write(IN_A_TRANSACTION);

  const mount = `${directory}:/app/prisma/migrations:ro`;
  const next = await composeFileWith({
    "migrate-next": {
      from: "migrate",
      change: (service) => ({
        ...service,
        image: NEXT_IMAGE,
        volumes: [mount],
      }),
    },
    "app-next": {
      from: "app",
      change: (service) => ({
        ...service,
        image: NEXT_IMAGE,
        volumes: [mount],
        ports: ["127.0.0.1:3303:3000"],
      }),
    },
  });
  const files = [next.file];
  const prismaCli = (...args: string[]) =>
    compose(
      [
        "run",
        "--rm",
        "--no-deps",
        "-T",
        "migrate-next",
        "pnpm",
        "exec",
        "prisma",
        ...args,
      ],
      { files, allowFailure: true },
    );
  const deploy = () => prismaCli("migrate", "deploy");
  const hasColumn = async () =>
    (
      await prisma.$queryRaw<unknown[]>`
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'Canvas' AND column_name = 'drillNote'`
    ).length === 1;

  const owner = await createUser("migration");
  const canvasId = await createCanvas(owner, "Migration drill");
  const oldRelease = { written: [] as string[], refused: 0, notReady: 0 };
  let running = true;
  const working = (async () => {
    for (let turn = 0; running; turn += 1) {
      const { status, json } = await api(
        owner,
        "POST",
        "/api/v1/canvas-items",
        noteBody(canvasId, `old release ${turn}`),
        APP_DIRECT_URL,
      );
      if (status === 201) oldRelease.written.push(json["id"] as string);
      else oldRelease.refused += 1;
      if ((await statusOf(`${APP_DIRECT_URL}/api/ready`)) !== 200)
        oldRelease.notReady += 1;
      await sleep(150);
    }
  })();

  const findings: Finding[] = [];
  const check = (measure: string, value: string, ok: boolean) =>
    findings.push({ measure, value, ok });
  const nextStaysOut = async (when: string) => {
    const status = await statusOf(`${NEXT_APP_URL}/api/ready`);
    check(
      `New release gets no traffic ${when}`,
      `readiness ${status}`,
      status === 503,
    );
  };

  try {
    await compose(["up", "-d", "--no-deps", "app-next"], { files });
    await until(
      "the new release to start",
      async () => (await statusOf(`${NEXT_APP_URL}/api/health`)) === 200,
      60_000,
    );
    await nextStaysOut("before its migration");

    const first = await deploy();
    check(
      "Fails halfway, written between BEGIN and COMMIT",
      `exit ${first.status}, column ${(await hasColumn()) ? "left behind" : "rolled back"}`,
      first.status !== 0 && !(await hasColumn()),
    );
    await nextStaysOut("after that failure");
    const again = await deploy();
    check(
      "Running it again without a decision",
      `exit ${again.status}${again.output.includes("P3009") ? ", refused (P3009)" : ""}`,
      again.status !== 0 && again.output.includes("P3009"),
    );

    const resolve = () =>
      prismaCli("migrate", "resolve", "--rolled-back", NAME);
    const marked = await resolve();
    check(
      "Marked as rolled back",
      `exit ${marked.status}`,
      marked.status === 0,
    );
    write(PLAIN);
    const second = await deploy();
    check(
      "Fails halfway, without them",
      `exit ${second.status}, column ${(await hasColumn()) ? "left behind" : "rolled back"}`,
      second.status !== 0 && (await hasColumn()),
    );
    await sleep(3_000);
    await nextStaysOut("with half of its schema in place");

    await resolve();
    write(REPAIRED);
    const repaired = await deploy();
    check(
      "Repaired migration",
      `exit ${repaired.status}`,
      repaired.status === 0,
    );
    const waited = await until(
      "the new release",
      async () => (await statusOf(`${NEXT_APP_URL}/api/ready`)) === 200,
      30_000,
    ).catch(() => Infinity);
    check(
      "New release ready, without a restart",
      `${(waited / 1000).toFixed(1)} s after the migration`,
      Number.isFinite(waited),
    );

    const fromNext = await api(
      owner,
      "POST",
      "/api/v1/canvas-items",
      noteBody(canvasId, "new release"),
      NEXT_APP_URL,
    );
    const read = await api(
      owner,
      "GET",
      `/api/v1/canvas-items/${String(fromNext.json["id"])}`,
      undefined,
      APP_DIRECT_URL,
    );
    check(
      "Written by the new release, read by the old one",
      `HTTP ${fromNext.status} and ${read.status}`,
      fromNext.status === 201 && read.status === 200,
    );
  } finally {
    running = false;
    await working;
    await compose(["rm", "--stop", "--force", "app-next"], {
      files,
      allowFailure: true,
    });
    next.remove();
    rmSync(directory, { recursive: true, force: true });
  }

  const kept = await prisma.canvasItem.count({
    where: { id: { in: oldRelease.written }, deletedAt: null },
  });
  check(
    "Old release through all of it",
    `${oldRelease.written.length} writes accepted, ${oldRelease.refused} refused, ${oldRelease.notReady} times not ready, ${kept} stored`,
    oldRelease.refused === 0 &&
      oldRelease.notReady === 0 &&
      kept === oldRelease.written.length,
  );
  return findings;
}
