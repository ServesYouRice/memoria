/** What a public link, a share and a placement open, and what they no longer do. */
import { randomBytes } from "crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as MutationLock from "@/lib/canvas/mutation-lock";

const state = vi.hoisted(() => ({
  user: null as null | { id: string; email: string },
  beforeLock: null as null | (() => Promise<void>),
}));
vi.mock("@/lib/cache/redis-client", () => ({ getRedisClient: () => null }));
vi.mock("@/lib/cache/canvas-cache", () => ({
  invalidateCanvasCache: vi.fn(async () => undefined),
}));
vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => (state.user ? { user: state.user } : null)),
}));
vi.mock("@/lib/uploads/private-storage", () => ({
  readPrivateUploadObject: vi.fn(async () => ({
    body: new Response("x").body,
    etag: '"1"',
    contentLength: 1,
  })),
}));
vi.mock("@/lib/canvas/mutation-lock", async (importOriginal) => {
  const actual = await importOriginal<typeof MutationLock>();
  return {
    ...actual,
    lockCanvasForMutation: async (
      ...args: Parameters<typeof actual.lockCanvasForMutation>
    ) => {
      const hook = state.beforeLock;
      state.beforeLock = null;
      await hook?.();
      return actual.lockCanvasForMutation(...args);
    },
  };
});

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { GET as listComments } from "@/app/api/v1/items/[itemId]/comments/route";
import { GET as readUploadRoute } from "@/app/api/v1/uploads/[assetId]/route";
import { GET as readShare } from "@/app/api/v1/share/[token]/route";
import {
  DELETE as deleteItem,
  PATCH as patchItem,
} from "@/app/api/v1/canvas-items/[itemId]/route";
import { rotatePublicCanvasLink } from "@/lib/sharing/public-links";
import { createPlacement } from "@/lib/placements/placements";

afterAll(async () => {
  await prisma.$disconnect();
});
beforeEach(() => {
  state.user = null;
  state.beforeLock = null;
});

const person = async () => {
  const email = `read-${randomBytes(8).toString("hex")}@example.com`;
  const user = await prisma.user.create({ data: { email } });
  return { id: user.id, email };
};
const canvasOf = (userId: string, extra: object = {}) =>
  prisma.canvas.create({ data: { name: "C", userId, ...extra } });
const publicLink = () => ({
  isPublic: true,
  shareToken: randomBytes(8).toString("hex"),
});
const shareWith = (
  canvasId: string,
  user: { id: string; email: string },
  role: "VIEW" | "EDIT",
) =>
  prisma.canvasShare.create({
    data: { canvasId, email: user.email, recipientId: user.id, role },
  });

async function picture(canvasId: string, userId: string) {
  const asset = await prisma.uploadAsset.create({
    data: {
      userId,
      canvasId,
      storageKey: `k/${randomBytes(8).toString("hex")}`,
      storageMode: "local",
      filename: "a.png",
      mimeType: "image/png",
      size: 1,
      status: "ACTIVE",
    },
  });
  return { asset, item: await card(canvasId, userId, asset.id) };
}
const card = (canvasId: string, userId: string, assetId: string) =>
  prisma.canvasItem.create({
    data: {
      canvasId,
      type: "IMAGE",
      positionX: 0,
      positionY: 0,
      width: 200,
      height: 100,
      content: { url: `/api/v1/uploads/${assetId}`, filename: "a.png" },
      createdById: userId,
    },
  });

type ReadUpload = (
  request: NextRequest,
  context: { params: Promise<{ assetId: string }> },
) => Promise<Response>;
const readUrl = (url: string) =>
  (readUploadRoute as unknown as ReadUpload)(
    new NextRequest(`http://localhost${url}`),
    {
      params: Promise.resolve({
        assetId: url.split("?")[0]!.split("/").pop()!,
      }),
    },
  );
const comments = (itemId: string, token?: string) =>
  listComments(
    new NextRequest(
      `http://localhost/c${token === undefined ? "" : `?share=${token}`}`,
    ),
    { params: Promise.resolve({ itemId }) },
  );
/** The picture's address as the public page receives it. */
async function addressOnPublicPage(token: string) {
  const response = await readShare(
    new NextRequest(`http://localhost/api/v1/share/${token}`),
    { params: Promise.resolve({ token }) },
  );
  const body = (await response.json()) as {
    items: Array<{ content: { url: string } }>;
  };
  return body.items[0]!.content.url;
}

describe("a public link", () => {
  it("opens comments and pictures until it is changed, then only the new one does", async () => {
    const owner = await person();
    const first = publicLink();
    const canvas = await canvasOf(owner.id, first);
    const { item } = await picture(canvas.id, owner.id);

    expect((await comments(item.id, first.shareToken)).status).toBe(200);
    const oldAddress = await addressOnPublicPage(first.shareToken);
    const before = await readUrl(oldAddress);
    expect(before.status).toBe(200);
    expect(before.headers.get("cache-control")).toContain("public");

    const { shareToken } = await rotatePublicCanvasLink(
      prisma,
      canvas.id,
      owner.id,
    );
    await prisma.comment.create({
      data: { itemId: item.id, userId: owner.id, content: "after the change" },
    });

    for (const stale of [undefined, first.shareToken, ""]) {
      const response = await comments(item.id, stale);
      expect(response.status).toBe(401);
      expect(await response.text()).not.toContain("after the change");
    }
    expect((await readUrl(oldAddress)).status).toBe(401);
    expect((await readUrl(oldAddress.split("?")[0]!)).status).toBe(401);

    // Signed in changes nothing for someone who only holds the old link.
    state.user = await person();
    expect((await comments(item.id, first.shareToken)).status).toBe(403);
    expect((await readUrl(oldAddress)).status).toBe(404);

    state.user = null;
    expect(await (await comments(item.id, shareToken!)).text()).toContain(
      "after the change",
    );
    expect((await readUrl(await addressOnPublicPage(shareToken!))).status).toBe(
      200,
    );
  });

  it("is not needed by the owner or by people with a share", async () => {
    const [owner, guest] = [await person(), await person()];
    const canvas = await canvasOf(owner.id, publicLink());
    await shareWith(canvas.id, guest, "VIEW");
    const { asset, item } = await picture(canvas.id, owner.id);
    for (const user of [owner, guest]) {
      state.user = user;
      expect((await comments(item.id)).status).toBe(200);
      const response = await readUrl(`/api/v1/uploads/${asset.id}`);
      expect(response.status).toBe(200);
      // The address has no token in it, so no shared cache may keep it.
      expect(response.headers.get("cache-control")).toContain("private");
    }
  });
});

describe("a picture placed on a second canvas", () => {
  async function placed(extra: object = {}) {
    const [owner, guest] = [await person(), await person()];
    const home = await canvasOf(owner.id);
    const second = await canvasOf(owner.id, extra);
    await shareWith(second.id, guest, "VIEW");
    const { asset, item } = await picture(home.id, owner.id);
    await createPlacement(prisma, {
      itemId: item.id,
      canvasId: second.id,
      userId: owner.id,
    });
    return { owner, guest, second, item, url: `/api/v1/uploads/${asset.id}` };
  }

  it("opens for people on that canvas while the card is live there", async () => {
    const { guest, item, url } = await placed();
    state.user = guest;
    expect((await readUrl(url)).status).toBe(200);
    state.user = await person();
    expect((await readUrl(url)).status).toBe(404);
    state.user = guest;
    await prisma.canvasItem.update({
      where: { id: item.id },
      data: { deletedAt: new Date() },
    });
    expect((await readUrl(url)).status).toBe(404);
  });

  it("opens with that canvas's current public link only", async () => {
    const link = publicLink();
    const { url } = await placed(link);
    expect((await readUrl(`${url}?share=${link.shareToken}`)).status).toBe(200);
    expect((await readUrl(`${url}?share=another`)).status).toBe(401);
    expect((await readUrl(url)).status).toBe(401);
  });

  it("does not open through a card somewhere else that names the file", async () => {
    const [owner, other] = [await person(), await person()];
    const { asset } = await picture((await canvasOf(owner.id)).id, owner.id);
    const own = await card((await canvasOf(other.id)).id, other.id, asset.id);
    await createPlacement(prisma, {
      itemId: own.id,
      canvasId: (await canvasOf(other.id)).id,
      userId: other.id,
    });
    state.user = other;
    expect((await readUrl(`/api/v1/uploads/${asset.id}`)).status).toBe(404);
  });
});

describe("a card moved to a canvas the editor cannot open", () => {
  it.each(["PATCH", "DELETE"] as const)("refuses a late %s", async (method) => {
    const [owner, editor] = [await person(), await person()];
    const shared = await canvasOf(owner.id);
    const closed = await canvasOf(owner.id);
    await shareWith(shared.id, editor, "EDIT");
    const item = await prisma.canvasItem.create({
      data: {
        canvasId: shared.id,
        type: "BOOKMARK",
        positionX: 0,
        positionY: 0,
        width: 200,
        height: 100,
        content: { url: "https://a.example", title: "mine" },
        createdById: owner.id,
      },
    });
    state.user = editor;
    state.beforeLock = async () => {
      // The version is the one the editor saw: only the canvas tells them apart.
      await prisma.canvasItem.update({
        where: { id: item.id },
        data: { canvasId: closed.id },
      });
    };
    const response = await (method === "PATCH" ? patchItem : deleteItem)(
      new NextRequest("http://localhost/i", {
        method,
        body: JSON.stringify({
          version: 1,
          ...(method === "PATCH" && {
            content: { url: "https://a.example", title: "theirs" },
          }),
        }),
      }),
      { params: Promise.resolve({ itemId: item.id }) },
    );
    expect(response.status).toBe(404);
    expect(
      await prisma.canvasItem.findUniqueOrThrow({ where: { id: item.id } }),
    ).toMatchObject({
      version: 1,
      deletedAt: null,
      content: { title: "mine" },
    });
  });
});
