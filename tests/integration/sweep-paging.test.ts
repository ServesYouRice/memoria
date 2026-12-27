import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OutboxJob, PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import {
  RECAP_USER_JOB,
  createWeeklyRecapSweepHandler,
} from "@/lib/recap/weekly-recap";
import {
  REMINDER_FIRE_JOB,
  createReminderSweepHandler,
} from "@/lib/reminders/item-reminders";

/**
 * The sweeps read 500 rows at a time while the rows keep changing. What
 * happens to the last row of a page must not skip the rows after it.
 */

const ROWS = 502;
let run: string;
// "0…" sorts before every cuid, so the first page holds only these rows.
const key = (index: number) => `${run}-${String(index).padStart(4, "0")}`;
const all = Array.from({ length: ROWS }, (_, index) => index);

beforeEach(async () => {
  run = `0${randomBytes(6).toString("hex")}`;
  await prisma.user.createMany({
    data: all.map((i) => ({ id: key(i), email: `${key(i)}@example.com` })),
  });
  await prisma.canvas.createMany({
    data: all.map((i) => ({ id: key(i), name: "Board", userId: key(i) })),
  });
});

afterEach(async () => {
  await prisma.outboxJob.deleteMany({
    where: { dedupeKey: { contains: `${run}-` } },
  });
  await prisma.canvas.deleteMany({ where: { id: { startsWith: `${run}-` } } });
  await prisma.user.deleteMany({ where: { id: { startsWith: `${run}-` } } });
});

afterAll(() => prisma.$disconnect());

/** Runs `change` with the last row of the first full page. */
function changing(
  model: "user" | "itemReminder",
  change: (id: string) => Promise<unknown>,
): PrismaClient {
  let changed = false;
  const findMany = async ({
    args,
    query,
  }: {
    args: never;
    query: (args: never) => Promise<unknown>;
  }) => {
    const page = (await query(args)) as Array<{ id: string }>;
    if (!changed && page.length === 500) {
      changed = true;
      await change(page.at(-1)!.id);
    }
    return page as never;
  };
  return prisma.$extends({
    query: { [model]: { findMany } },
  }) as unknown as PrismaClient;
}

const queued = async (type: string) =>
  (
    await prisma.outboxJob.findMany({
      where: { type, dedupeKey: { contains: `${run}-` } },
      select: { payload: true },
    })
  ).map((job) => job.payload as { userId?: string; reminderId?: string });

describe("sweeps over changing rows (PostgreSQL)", () => {
  it("queues every weekly recap when an account is deleted between pages", async () => {
    const client = changing("user", async (id) => {
      expect(id).toBe(key(499));
      await prisma.canvas.delete({ where: { id } });
      await prisma.user.delete({ where: { id } });
    });
    await createWeeklyRecapSweepHandler(client)({
      id: "job",
      payload: { weekStart: "2026-11-02" },
    } as unknown as OutboxJob);

    const users = (await queued(RECAP_USER_JOB)).map((job) => job.userId);
    expect(users.sort()).toEqual(all.map(key));
  }, 60_000);

  it("queues every due reminder when one fires between pages", async () => {
    await prisma.canvasItem.createMany({
      data: all.map((i) => ({
        id: key(i),
        canvasId: key(i),
        type: "NOTE" as const,
        positionX: 0,
        positionY: 0,
        width: 100,
        height: 100,
        content: { text: "Note" },
        createdById: key(i),
      })),
    });
    await prisma.itemReminder.createMany({
      data: all.map((i) => ({
        id: key(i),
        userId: key(i),
        itemId: key(i),
        remindAt: new Date("2020-01-01T00:00:00.000Z"),
      })),
    });
    const client = changing("itemReminder", (id) =>
      prisma.itemReminder.update({
        where: { id },
        data: { firedAt: new Date() },
      }),
    );
    await createReminderSweepHandler(client)({
      id: "job",
      payload: {},
    } as unknown as OutboxJob);

    const reminders = (await queued(REMINDER_FIRE_JOB)).map(
      (job) => job.reminderId,
    );
    expect(reminders.sort()).toEqual(all.map(key));
  }, 60_000);
});
