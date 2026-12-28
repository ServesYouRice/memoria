import { randomBytes } from "crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/lib/api/auth", () => ({
  requireAuth: async () => ({
    userId: auth.userId,
    email: `${auth.userId}@example.com`,
  }),
}));
vi.mock("@/lib/auth/credentials", () => ({
  getCredentialPasswordHash: async () => "hash",
}));
vi.mock("@/lib/auth/password", () => ({ verifyPassword: async () => true }));
vi.mock("@/lib/cache/redis-client", () => ({ getRedisClient: () => null }));

import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/v1/users/account/exports/route";
import { DELETE as deleteExport } from "@/app/api/v1/users/account/exports/[exportId]/route";
import { DELETE as deleteAccount } from "@/app/api/v1/users/account/route";
import {
  createAccountExportBuildHandler,
  createAccountExportDeleteHandler,
} from "@/lib/account-export/outbox-handler";
import { prisma } from "@/lib/db";
import { claimOutboxJobs } from "@/lib/outbox/repository";
import { createMaintenanceRetentionHandler } from "@/lib/retention/outbox-handler";

let uploads = "";
beforeAll(async () => {
  uploads = await mkdtemp(join(tmpdir(), "memoria-abandoned-"));
  vi.stubEnv("UPLOAD_STORAGE", "local");
  vi.stubEnv("UPLOAD_LOCAL_DIR", uploads);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(uploads, { recursive: true, force: true });
  await prisma.$disconnect();
});

const request = (method: string) =>
  new NextRequest("http://localhost/api/v1/users/account/exports", { method });
const call = async (handler: typeof GET, method: string) =>
  (await handler(request(method), undefined as never)).json();

async function seedRunningExport(job: { attempts: number }) {
  const user = await prisma.user.create({
    data: { email: `abandoned-${randomBytes(6).toString("hex")}@example.com` },
  });
  auth.userId = user.id;
  const first = await call(POST, "POST");
  // A worker took the job and died: the lease ran out, nobody renewed it.
  await prisma.accountExport.update({
    where: { id: first.id },
    data: { status: "RUNNING", startedAt: new Date(Date.now() - 3_600_000) },
  });
  await prisma.outboxJob.update({
    where: { dedupeKey: `account-export.build:${first.id}` },
    data: {
      status: "RUNNING",
      attempts: job.attempts,
      leaseOwner: "dead-worker",
      leaseExpiresAt: new Date(Date.now() - 60_000),
    },
  });
  return first.id as string;
}

/** What any living worker does on its next turn. */
const nextWorkerTurn = () =>
  claimOutboxJobs(prisma, {
    owner: "living-worker",
    limit: 50,
    leaseMs: 30_000,
    types: ["account-export.build"],
  });

describe("an account export whose worker died (PostgreSQL)", () => {
  it("shows as failed after the last attempt, and a new request starts a new one", async () => {
    const id = await seedRunningExport({ attempts: 3 });
    await nextWorkerTurn();

    const { exports } = await call(GET, "GET");
    expect(exports).toHaveLength(1);
    expect(exports[0]).toMatchObject({ id, status: "FAILED" });
    expect(exports[0].lastError).toContain("Start a new export");

    const next = await call(POST, "POST");
    expect(next.id).not.toBe(id);
    expect(next.status).toBe("QUEUED");
  });

  it("starts a new one even when nobody looked at the list first", async () => {
    const id = await seedRunningExport({ attempts: 3 });
    await nextWorkerTurn();

    expect((await call(POST, "POST")).id).not.toBe(id);
  });

  it("stays running while the queue still has an attempt left", async () => {
    const id = await seedRunningExport({ attempts: 1 });
    await nextWorkerTurn();

    const { exports } = await call(GET, "GET");
    expect(exports[0]).toMatchObject({ id, status: "RUNNING" });
    expect((await call(POST, "POST")).id).toBe(id);
  });
});

/** The archive an attempt uploaded before its worker died. */
async function leaveArchive(exportId: string, attempt: number) {
  const job = await prisma.outboxJob.findUniqueOrThrow({
    where: { dedupeKey: `account-export.build:${exportId}` },
  });
  const path = join(
    uploads,
    `account-exports/${auth.userId}/${exportId}/${job.id}-${attempt}.jsonl.gz`,
  );
  const write = async () => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "archive");
  };
  await write();
  return { path, write };
}

/** Runs the deletions queued for an export that are due at `at`, each once. */
async function runDeletions(exportId: string, at = new Date()) {
  const jobs = await prisma.outboxJob.findMany({
    where: {
      type: "account-export.delete",
      status: "PENDING",
      nextRunAt: { lte: at },
      payload: { path: ["storageKey"], string_contains: exportId },
    },
  });
  for (const job of jobs) {
    await createAccountExportDeleteHandler(prisma)(job);
    await prisma.outboxJob.update({
      where: { id: job.id },
      data: { status: "COMPLETED", completedAt: new Date() },
    });
  }
  return jobs.length;
}

const inAnHour = () => new Date(Date.now() + 3_600_000);

describe("the file a dead worker left (PostgreSQL)", () => {
  it.each([1, 3])(
    "goes when the export is closed, whichever attempt left it (%i)",
    async (attempt) => {
      const id = await seedRunningExport({ attempts: 3 });
      const { path, write } = await leaveArchive(id, attempt);
      await nextWorkerTurn();
      await call(GET, "GET");

      await runDeletions(id);
      expect(existsSync(path)).toBe(false);

      // A worker that was only slow uploads after all, then dies.
      await write();
      await runDeletions(id, inAnHour());
      expect(existsSync(path)).toBe(false);
      const row = await prisma.accountExport.findUniqueOrThrow({
        where: { id },
      });
      expect(row.status).toBe("FAILED");
    },
  );

  it("goes even when the owner never comes back", async () => {
    const id = await seedRunningExport({ attempts: 3 });
    const { path } = await leaveArchive(id, 3);
    await nextWorkerTurn();
    await createMaintenanceRetentionHandler(prisma)({
      id: `retention-${id}`,
      type: "retention.maintenance",
      payload: {},
    } as never);

    await runDeletions(id);
    expect(existsSync(path)).toBe(false);
  });

  it("goes when the owner deletes the running export", async () => {
    const id = await seedRunningExport({ attempts: 1 });
    const { path, write } = await leaveArchive(id, 1);
    const response = await deleteExport(request("DELETE"), {
      params: Promise.resolve({ exportId: id }),
    });
    expect(response.status).toBe(200);

    await runDeletions(id);
    expect(existsSync(path)).toBe(false);
    await write();
    await runDeletions(id, inAnHour());
    expect(existsSync(path)).toBe(false);
  });

  it("goes with the account", async () => {
    const id = await seedRunningExport({ attempts: 2 });
    const { path } = await leaveArchive(id, 2);
    const response = await deleteAccount(
      new NextRequest("http://localhost/api/v1/users/account", {
        method: "DELETE",
        body: JSON.stringify({ password: "secret", confirmation: "DELETE" }),
      }),
    );
    expect(response.status).toBe(200);

    await runDeletions(id);
    expect(existsSync(path)).toBe(false);
  });

  it("goes when a later attempt finishes, whose own archive stays", async () => {
    const id = await seedRunningExport({ attempts: 1 });
    const { path } = await leaveArchive(id, 1);
    const job = await prisma.outboxJob.update({
      where: { dedupeKey: `account-export.build:${id}` },
      data: { attempts: 2 },
    });
    await createAccountExportBuildHandler(prisma)(job);
    const row = await prisma.accountExport.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe("COMPLETED");

    await runDeletions(id, inAnHour());
    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(uploads, row.storageKey!))).toBe(true);
  });
});
