import { randomBytes } from "crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/lib/api/auth", () => ({
  requireAuth: async () => ({ userId: auth.userId }),
}));
vi.mock("@/lib/cache/redis-client", () => ({ getRedisClient: () => null }));

import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/v1/users/account/exports/route";
import { prisma } from "@/lib/db";
import { claimOutboxJobs } from "@/lib/outbox/repository";

afterAll(async () => {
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
