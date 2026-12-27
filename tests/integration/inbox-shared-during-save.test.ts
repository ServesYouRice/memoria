/**
 * A save without an explicit canvas goes to the person's Inbox only while
 * nobody else can see it. Here the Inbox is shared while a save is under
 * way: the share is written but not committed when the save looks for the
 * Inbox, and commits while the save waits for the canvas lock.
 */
import { randomBytes } from "crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const caller = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/lib/cache/canvas-cache", () => ({
  invalidateCanvasCache: vi.fn(async () => undefined),
}));
vi.mock("@/lib/api/api-key-auth", () => ({
  authenticateApiKey: async () => ({
    apiKeyId: "key",
    user: { id: caller.userId },
  }),
  checkApiKeyRateLimit: async () => ({ allowed: true }),
  getApiKeyRateLimitHeaders: () => ({}),
}));

import { POST as clip } from "@/app/api/v1/extensions/clip/route";
import { saveToInbox } from "@/lib/agents/inbox";
import { prisma } from "@/lib/db";
import { importNextChunk } from "@/lib/import/bookmark-import";
import { ClipBatchSource, saveClipBatch } from "@/lib/services/clip-batch";

afterAll(() => prisma.$disconnect());

const unique = () => randomBytes(6).toString("hex");
const link = { url: "https://example.com/a", title: "A" };

async function person() {
  const user = await prisma.user.create({
    data: { email: `inbox-race-${unique()}@example.com` },
  });
  const inbox = await prisma.canvas.create({
    data: { userId: user.id, name: "Inbox" },
  });
  await prisma.user.update({
    where: { id: user.id },
    data: { inboxCanvasId: inbox.id },
  });
  return { user, inbox };
}

/** Waits until another session waits for a lock on the Canvas row. */
async function someoneWaits() {
  for (let i = 0; i < 100; i += 1) {
    const [row] = await prisma.$queryRaw<{ waiting: bigint }[]>`
      SELECT count(*) AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
        AND query LIKE '%"Canvas"%FOR UPDATE%'`;
    if (Number(row!.waiting) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the save never waited for the canvas");
}

async function shareDuring<T>(canvasId: string, save: () => Promise<T>) {
  let saving!: Promise<PromiseSettledResult<T>[]>;
  await prisma.$transaction(
    async (tx) => {
      await tx.canvasShare.create({
        data: { canvasId, email: `friend-${unique()}@example.com` },
      });
      saving = Promise.allSettled([save()]);
      await Promise.race([someoneWaits(), saving]);
    },
    { timeout: 15_000 },
  );
  return (await saving)[0]!;
}

const refused = {
  status: "rejected",
  reason: expect.objectContaining({ status: 409 }),
};

describe("an Inbox shared during a save", () => {
  it("refuses a batch of links", async () => {
    const { user, inbox } = await person();
    const outcome = await shareDuring(inbox.id, () =>
      saveClipBatch({
        userId: user.id,
        source: ClipBatchSource.EXTENSION,
        data: { idempotencyKey: `race-${unique()}`, links: [link] },
      }),
    );
    expect(outcome).toMatchObject(refused);
    expect(
      await prisma.canvasItem.count({ where: { canvasId: inbox.id } }),
    ).toBe(0);
  });

  it("refuses a single page, unless the canvas was chosen", async () => {
    const send = (canvasId?: string) =>
      clip(
        new NextRequest("http://localhost/api/v1/extensions/clip", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...link, canvasId }),
        }),
        { params: Promise.resolve({}) },
      );
    const { user, inbox } = await person();
    caller.userId = user.id;
    const outcome = await shareDuring(inbox.id, () => send());
    expect(outcome.status === "fulfilled" && outcome.value.status).toBe(409);
    expect(
      await prisma.canvasItem.count({ where: { canvasId: inbox.id } }),
    ).toBe(0);
    expect((await send(inbox.id)).status).toBe(200);
  });

  it("refuses an app's save", async () => {
    const { user, inbox } = await person();
    const agentProfile = await prisma.agentProfile.create({
      data: {
        userId: user.id,
        name: "App",
        enabledRungs: [0, 1, 2, 3, 4, 5, 6],
        maxCapabilityRung: 6,
        allowedCanvasIds: [inbox.id],
      },
    });
    const outcome = await shareDuring(inbox.id, () =>
      saveToInbox({
        actor: { userId: user.id, agentProfileId: agentProfile.id },
        agentProfile,
        data: link,
      }),
    );
    expect(outcome).toMatchObject(refused);
    expect(
      await prisma.canvasItem.count({ where: { canvasId: inbox.id } }),
    ).toBe(0);
  });

  it("refuses an import", async () => {
    const { user, inbox } = await person();
    const record = await prisma.bookmarkImport.create({
      data: {
        userId: user.id,
        fileName: "bookmarks.html",
        format: "html",
        fileHash: unique(),
        destination: "INBOX",
        total: 1,
        links: [{ ...link, tags: [], folder: null, addedAt: null }],
      },
    });
    const outcome = await shareDuring(inbox.id, () =>
      importNextChunk(prisma, record.id),
    );
    expect(outcome).toMatchObject(refused);
    expect(
      await prisma.canvasItem.count({ where: { canvasId: inbox.id } }),
    ).toBe(0);
  });
});
