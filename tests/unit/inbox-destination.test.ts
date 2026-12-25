/**
 * IMP-162 — captures without an explicit canvas go to the person's recorded,
 * private Inbox: renaming it changes nothing, a second canvas called Inbox
 * is ignored, and a shared Inbox is never chosen silently.
 */
import { describe, expect, it } from "vitest";
import type { Prisma } from "@/generated/prisma/client";
import { findOrCreateInbox } from "@/lib/services/clip-batch";
import { findInbox } from "@/lib/services/inbox-destination";

interface FakeCanvas {
  id: string;
  userId: string;
  name: string;
  createdAt: number;
  deletedAt?: Date | null;
  isTemplate?: boolean;
  isPublic?: boolean;
  shareToken?: string | null;
  shares?: number;
  embeds?: number;
  invitations?: number;
}

function fakeDb(canvases: FakeCanvas[], inboxCanvasId: string | null = null) {
  const state = { canvases: [...canvases], inboxCanvasId, created: 0 };
  const live = (c: FakeCanvas, where: Record<string, unknown>) =>
    (where.id === undefined || c.id === where.id) &&
    (where.userId === undefined || c.userId === where.userId) &&
    (where.name === undefined || c.name === where.name) &&
    (where.deletedAt !== null || !c.deletedAt) &&
    (where.isTemplate === undefined || !c.isTemplate);
  const pick = (c: FakeCanvas) => ({ id: c.id, name: c.name });
  const db = {
    $queryRaw: async () => [{ locked: 1 }],
    user: {
      findUnique: async () => ({ inboxCanvasId: state.inboxCanvasId }),
      updateMany: async ({
        where,
        data,
      }: {
        where: { inboxCanvasId: string | null };
        data: { inboxCanvasId: string };
      }) => {
        if (where.inboxCanvasId !== state.inboxCanvasId) return { count: 0 };
        state.inboxCanvasId = data.inboxCanvasId;
        return { count: 1 };
      },
    },
    canvas: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const c = state.canvases.find((canvas) => canvas.id === where.id);
        return c
          ? {
              isPublic: Boolean(c.isPublic),
              shareToken: c.shareToken ?? null,
              _count: {
                shares: c.shares ?? 0,
                embeds: c.embeds ?? 0,
                shareInvitations: c.invitations ?? 0,
              },
            }
          : null;
      },
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        const c = state.canvases.find((canvas) => live(canvas, where));
        return c ? pick(c) : null;
      },
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        state.canvases
          .filter((canvas) => live(canvas, where))
          .sort((a, b) => a.createdAt - b.createdAt)
          .map(pick),
      count: async () => state.canvases.length,
      create: async ({ data }: { data: { userId: string; name: string } }) => {
        state.created += 1;
        const canvas = {
          id: `new-${state.created}`,
          createdAt: 1_000 + state.created,
          ...data,
        };
        state.canvases.push(canvas);
        return pick(canvas);
      },
    },
  };
  return { state, tx: db as unknown as Prisma.TransactionClient };
}

describe("default capture destination (IMP-162)", () => {
  it("keeps saving to the recorded Inbox after it is renamed", async () => {
    const { state, tx } = fakeDb(
      [
        { id: "renamed", userId: "u1", name: "Reading", createdAt: 1 },
        { id: "other", userId: "u1", name: "Inbox", createdAt: 2 },
      ],
      "renamed",
    );
    await expect(findOrCreateInbox(tx, "u1")).resolves.toBe("renamed");
    expect(state.created).toBe(0);
  });

  it("never picks a shared canvas called Inbox, even the oldest", async () => {
    const { state, tx } = fakeDb([
      { id: "team", userId: "u1", name: "Inbox", createdAt: 1, shares: 2 },
      { id: "mine", userId: "u1", name: "Inbox", createdAt: 2 },
    ]);
    await expect(findOrCreateInbox(tx, "u1")).resolves.toBe("mine");
    // Adopted and recorded, so later saves find it by id.
    expect(state.inboxCanvasId).toBe("mine");
  });

  it("asks for a choice when the Inbox has a public link or embed", async () => {
    for (const shared of [
      { shareToken: "tok" },
      { isPublic: true },
      { embeds: 1 },
      { invitations: 1 },
    ]) {
      const { state, tx } = fakeDb(
        [{ id: "inbox", userId: "u1", name: "Inbox", createdAt: 1, ...shared }],
        "inbox",
      );
      await expect(findOrCreateInbox(tx, "u1")).rejects.toMatchObject({
        status: 409,
      });
      expect(state.created).toBe(0);
    }
  });

  it("does not create a second Inbox when the only one is shared", async () => {
    const { state, tx } = fakeDb([
      { id: "team", userId: "u1", name: "Inbox", createdAt: 1, shares: 1 },
    ]);
    await expect(findOrCreateInbox(tx, "u1")).rejects.toMatchObject({
      status: 409,
    });
    expect(state.created).toBe(0);
    expect(state.inboxCanvasId).toBeNull();
  });

  it("creates and records a private Inbox when the recorded one is in Trash", async () => {
    const { state, tx } = fakeDb(
      [
        {
          id: "trashed",
          userId: "u1",
          name: "Inbox",
          createdAt: 1,
          deletedAt: new Date(),
        },
      ],
      "trashed",
    );
    const id = await findOrCreateInbox(tx, "u1");
    expect(id).toBe("new-1");
    expect(state.inboxCanvasId).toBe("new-1");
    // Once recorded, a second save reuses it.
    await expect(findOrCreateInbox(tx, "u1")).resolves.toBe("new-1");
    expect(state.created).toBe(1);
  });

  it("reports the audience of the Inbox", async () => {
    const { tx } = fakeDb(
      [{ id: "inbox", userId: "u1", name: "Inbox", createdAt: 1, shares: 1 }],
      "inbox",
    );
    await expect(findInbox(tx, "u1")).resolves.toMatchObject({
      id: "inbox",
      audience: "shared",
    });
  });
});
