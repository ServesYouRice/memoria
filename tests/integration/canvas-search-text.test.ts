/**
 * Search inside a canvas matches the words on the cards, not the JSON they
 * are stored in.
 */
import { randomBytes } from "crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ user: { id: "", email: "" } }));
vi.mock("@/lib/cache/redis-client", () => ({ getRedisClient: () => null }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => session) }));

import { prisma } from "@/lib/db";
import { GET as searchCanvas } from "@/app/api/v1/canvas-items/search/route";
import { GET as searchAll } from "@/app/api/v1/search/route";
import { parseCanvasItemContent } from "@/lib/validation/canvas-item";

let canvasId = "";

const CARDS = {
  note: ["NOTE", { text: 'Mum said "yes" <strong>today</strong>' }],
  percent: ["TEXT", { text: "100% sure" }],
  underscore: ["TEXT", { text: "file_name" }],
  backslash: ["TEXT", { text: "C:\\Temp" }],
  link: ["BOOKMARK", { url: "https://a.example/tea", title: "Green tea" }],
  poll: [
    "POLL",
    {
      question: "Where to?",
      options: [
        { id: "1", text: 'The "Old" Inn' },
        { id: "2", text: "Home" },
      ],
    },
  ],
  table: [
    "TABLE",
    {
      columns: [{ id: "c1", width: 120 }],
      rows: [{ id: "r1", height: 36 }],
      cells: { "r1:c1": 'size 5"' },
    },
  ],
  image: [
    "IMAGE",
    { url: "https://a.example/x.png", filename: "x.png", alt: "Harbour" },
  ],
} as const;

beforeAll(async () => {
  const user = await prisma.user.create({
    data: { email: `words-${randomBytes(8).toString("hex")}@example.com` },
  });
  session.user = { id: user.id, email: user.email };
  const canvas = await prisma.canvas.create({
    data: { name: "Words", userId: user.id },
  });
  canvasId = canvas.id;
  for (const [name, [type, content]] of Object.entries(CARDS))
    await prisma.canvasItem.create({
      data: {
        canvasId,
        type,
        positionX: 0,
        positionY: 0,
        width: 200,
        height: 100,
        tags: [`card-${name}`],
        content: parseCanvasItemContent(type, content) as never,
        createdById: user.id,
      },
    });
});

afterAll(async () => {
  await prisma.$disconnect();
});

async function found(q: string) {
  const response = await searchCanvas(
    new Request(
      `http://localhost/api/v1/canvas-items/search?canvasId=${canvasId}&q=${encodeURIComponent(q)}`,
    ),
  );
  expect(response.status).toBe(200);
  const { itemIds } = (await response.json()) as { itemIds: string[] };
  const rows = await prisma.canvasItem.findMany({
    where: { id: { in: itemIds } },
    select: { tags: true },
  });
  return rows.map((row) => row.tags[0]!.slice("card-".length)).sort();
}

describe("search inside a canvas", () => {
  it.each([
    ['said "yes"', ["note"]],
    ["SAID", ["note"]],
    ["100%", ["percent"]],
    ["0% s", ["percent"]],
    ["file_name", ["underscore"]],
    ["fileXname", []],
    ["C:\\Temp", ["backslash"]],
    ["green", ["link"]],
    ["a.example/tea", ["link"]],
    ['the "old"', ["poll"]],
    ['size 5"', ["table"]],
    ["harbour", ["image"]],
    ["card-table", ["table"]],
    // Words of the storage format, not of any card.
    ["paragraph", []],
    ["plainText", []],
    ["strong", []],
  ])("%s", async (q, expected) => {
    expect(await found(q)).toEqual(expected);
  });

  it("finds a note by its words in the search over all canvases too", async () => {
    const results = async (q: string) =>
      (
        await (
          await searchAll(
            new Request(
              `http://localhost/api/v1/search?q=${encodeURIComponent(q)}`,
            ),
          )
        ).json()
      ).totalResults;
    expect(await results('said "yes" today')).toBe(1);
    expect(await results("strong>")).toBe(0);
  });
});
