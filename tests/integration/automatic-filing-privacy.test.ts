/** Links that are filed without asking never land where others can see them. */
import { randomBytes } from "crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import type * as MutationLock from "@/lib/canvas/mutation-lock";

const state = vi.hoisted(() => ({
  beforeLock: null as null | ((canvasId: string) => Promise<void>),
}));
vi.mock("@/lib/cache/redis-client", () => ({ getRedisClient: () => null }));
vi.mock("@/lib/cache/canvas-cache", () => ({
  invalidateCanvasCache: vi.fn(async () => undefined),
}));
vi.mock("@/lib/canvas/mutation-lock", async (importOriginal) => {
  const actual = await importOriginal<typeof MutationLock>();
  return {
    ...actual,
    lockCanvasForMutation: async (
      ...args: Parameters<typeof actual.lockCanvasForMutation>
    ) => {
      await state.beforeLock?.(args[1]);
      return actual.lockCanvasForMutation(...args);
    },
  };
});

import { prisma } from "@/lib/db";
import {
  acceptHomeBoardSuggestion,
  listHomeBoardSuggestions,
  proposeHomeBoard,
} from "@/lib/agents/home-board";
import {
  createBookmarkImport,
  importNextChunk,
} from "@/lib/import/bookmark-import";

afterAll(async () => {
  await prisma.$disconnect();
});

const person = () =>
  prisma.user.create({
    data: {
      email: `filing-${randomBytes(8).toString("hex")}@example.com`,
      autoFileItems: true,
    },
  });
const publicLink = () => ({
  isPublic: true,
  shareToken: randomBytes(8).toString("hex"),
});

describe("automatic filing", () => {
  async function seed(extra: object = {}) {
    const owner = await person();
    const link = (canvasId: string, title: string) =>
      prisma.canvasItem.create({
        data: {
          canvasId,
          type: "BOOKMARK",
          positionX: 0,
          positionY: 0,
          width: 200,
          height: 100,
          content: { url: "https://a.example", title },
          tags: ["travel", "italy", "rome"],
          createdById: owner.id,
        },
      });
    const inbox = await prisma.canvas.create({
      data: { name: "Inbox", userId: owner.id },
    });
    const target = await prisma.canvas.create({
      data: { name: "Rome trip", userId: owner.id, ...extra },
    });
    await link(target.id, "Flights");
    const item = await link(inbox.id, "Rome trip booking");
    return { owner, inbox, target, item };
  }
  const propose = (itemId: string) =>
    proposeHomeBoard(prisma, itemId, { aiAvailable: async () => false });
  const canvasOf = async (itemId: string) =>
    (await prisma.canvasItem.findUniqueOrThrow({ where: { id: itemId } }))
      .canvasId;

  it("files into a private canvas", async () => {
    const { target, item } = await seed();
    expect((await propose(item.id)).status).toBe("auto-filed");
    expect(await canvasOf(item.id)).toBe(target.id);
  });

  it("only suggests a public canvas, and says that others can see it", async () => {
    const { owner, inbox, target, item } = await seed(publicLink());
    expect((await propose(item.id)).status).toBe("proposed");
    // A repeated job does not file it either.
    expect((await propose(item.id)).status).toBe("skipped");
    expect(await canvasOf(item.id)).toBe(inbox.id);

    const listed = await listHomeBoardSuggestions({
      userId: owner.id,
      canvasId: inbox.id,
    });
    expect(listed.suggestions).toMatchObject([
      { itemId: item.id, boardId: target.id, shared: true },
    ]);

    // The person may still say yes.
    await acceptHomeBoardSuggestion({ userId: owner.id, itemId: item.id });
    expect(await canvasOf(item.id)).toBe(target.id);
  });

  it("keeps the suggestion when the canvas is shared just before the move", async () => {
    const { owner, inbox, target, item } = await seed();
    state.beforeLock = async () => {
      state.beforeLock = null;
      await prisma.canvas.update({
        where: { id: target.id },
        data: publicLink(),
      });
    };
    expect((await propose(item.id)).status).toBe("proposed");
    expect(await canvasOf(item.id)).toBe(inbox.id);
    const listed = await listHomeBoardSuggestions({
      userId: owner.id,
      canvasId: inbox.id,
    });
    expect(listed.suggestions).toMatchObject([
      { itemId: item.id, shared: true },
    ]);
  });
});

describe("bookmark import by folder", () => {
  async function importInto(userId: string, urls: string[]) {
    const record = await createBookmarkImport(prisma, {
      userId,
      fileName: "bookmarks.html",
      destination: "FOLDERS",
      enrich: false,
      parsed: {
        format: "html",
        folders: ["Recipes"],
        links: urls.map((url) => ({
          url,
          title: "saved",
          tags: [],
          folder: "Recipes",
          addedAt: null,
        })),
        invalid: 0,
      },
    });
    while (!(await importNextChunk(prisma, record.id)));
  }
  const countIn = (canvasId: string) =>
    prisma.canvasItem.count({ where: { canvasId } });

  it("leaves a public canvas of the same name alone and reuses a private one", async () => {
    const user = await person();
    const open = await prisma.canvas.create({
      data: { name: "Recipes", userId: user.id, ...publicLink() },
    });
    await importInto(user.id, ["https://one.example"]);
    expect(await countIn(open.id)).toBe(0);
    const made = await prisma.canvas.findFirstOrThrow({
      where: { userId: user.id, name: "Recipes", isPublic: false },
    });
    expect(await countIn(made.id)).toBe(1);

    await importInto(user.id, ["https://two.example"]);
    expect(await countIn(made.id)).toBe(2);
  });

  it("picks another canvas when the first is shared before it is locked", async () => {
    const user = await person();
    const canvas = await prisma.canvas.create({
      data: { name: "Recipes", userId: user.id },
    });
    state.beforeLock = async () => {
      state.beforeLock = null;
      await prisma.canvas.update({
        where: { id: canvas.id },
        data: publicLink(),
      });
    };
    await importInto(user.id, ["https://one.example"]);
    expect(await countIn(canvas.id)).toBe(0);
    expect(
      await prisma.canvasItem.count({ where: { canvas: { userId: user.id } } }),
    ).toBe(1);
  });
});
