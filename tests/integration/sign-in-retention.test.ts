import { randomBytes } from "crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { OutboxJob } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import {
  createMaintenanceRetentionHandler,
  ENDED_INVITATION_RETENTION_DAYS,
} from "@/lib/retention/outbox-handler";

const DAY = 86_400_000;
const tag = randomBytes(6).toString("hex");
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);
const longAgo = daysAgo(ENDED_INVITATION_RETENTION_DAYS + 1);
const lately = daysAgo(ENDED_INVITATION_RETENTION_DAYS - 1);
const later = daysAgo(-5);

let userId: string;
let canvasId: string;

beforeAll(async () => {
  const user = await prisma.user.create({
    data: { email: `retention-${tag}@example.test` },
  });
  userId = user.id;
  const canvas = await prisma.canvas.create({
    data: { userId, name: "Retention" },
  });
  canvasId = canvas.id;
});

afterAll(async () => {
  await prisma.registrationInvite.deleteMany({
    where: { tokenHash: { startsWith: `${tag}:` } },
  });
  await prisma.user.delete({ where: { id: userId } });
  await prisma.$disconnect();
});

const run = () =>
  createMaintenanceRetentionHandler(prisma)({
    id: `job-${tag}`,
    type: "retention.maintenance",
  } as OutboxJob);

const names = (rows: { name: string }[]) =>
  rows.map((row) => row.name.split(":")[1]).sort();

it("deletes ended sessions and long-ended invitations, and keeps the rest", async () => {
  await prisma.session.createMany({
    data: [
      // More than one batch.
      ...Array.from({ length: 501 }, (_, index) => ({
        token: `${tag}:ended-${index}`,
        userId,
        expiresAt: daysAgo(1),
        ipAddress: "192.0.2.1",
      })),
      { token: `${tag}:live`, userId, expiresAt: later },
    ],
  });
  const share = (
    name: string,
    expiresAt: Date,
    respondedAt: Date | null = null,
  ) => ({
    canvasId,
    invitedById: userId,
    email: "guest@example.test",
    tokenHash: `${tag}:${name}`,
    deliverySecret: "x",
    expiresAt,
    respondedAt,
    response: respondedAt ? ("DECLINED" as const) : null,
  });
  await prisma.canvasShareInvitation.createMany({
    data: [
      share("ran-out-long-ago", longAgo),
      share("answered-long-ago", later, longAgo),
      share("ran-out-lately", lately),
      share("answered-lately", later, lately),
      share("open", later),
    ],
  });
  const invite = (
    name: string,
    expiresAt: Date,
    usedAt: Date | null = null,
  ) => ({
    tokenHash: `${tag}:${name}`,
    email: "guest@example.test",
    expiresAt,
    usedAt,
  });
  await prisma.registrationInvite.createMany({
    data: [
      invite("ran-out-long-ago", longAgo),
      invite("used-long-ago", later, longAgo),
      invite("used-lately", later, lately),
      invite("open", later),
    ],
  });

  await run();
  // Safe to run twice.
  await run();

  const sessions = await prisma.session.findMany({ where: { userId } });
  expect(names(sessions.map((row) => ({ name: row.token })))).toEqual(["live"]);
  const shares = await prisma.canvasShareInvitation.findMany({
    where: { canvasId },
  });
  expect(names(shares.map((row) => ({ name: row.tokenHash })))).toEqual([
    "answered-lately",
    "open",
    "ran-out-lately",
  ]);
  const invites = await prisma.registrationInvite.findMany({
    where: { tokenHash: { startsWith: `${tag}:` } },
  });
  expect(names(invites.map((row) => ({ name: row.tokenHash })))).toEqual([
    "open",
    "used-lately",
  ]);
});
