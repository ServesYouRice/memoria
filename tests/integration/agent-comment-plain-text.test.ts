/** An app's comment is stored as typed, like a person's: plain text. */
import { randomBytes } from "crypto";
import { afterAll, expect, it } from "vitest";
import { createCanvasItemComment } from "@/lib/agents/service-core";
import { prisma } from "@/lib/db";

afterAll(() => prisma.$disconnect());

it("stores an app's comment without escaping or tags removed", async () => {
  const user = await prisma.user.create({
    data: {
      email: `agent-comment-${randomBytes(6).toString("hex")}@example.com`,
    },
  });
  const agentProfile = await prisma.agentProfile.create({
    data: { userId: user.id, name: "App" },
  });
  const canvas = await prisma.canvas.create({
    data: { userId: user.id, name: "Board" },
  });
  const item = await prisma.canvasItem.create({
    data: {
      canvasId: canvas.id,
      type: "NOTE",
      positionX: 0,
      positionY: 0,
      width: 100,
      height: 100,
      content: { text: "note" },
      createdById: user.id,
    },
  });
  const write = (content: string) =>
    createCanvasItemComment({
      actor: { userId: user.id, agentProfileId: agentProfile.id },
      itemId: item.id,
      content,
      summary: "comment",
    });

  const { comment } = await write('  Fish & chips <b>a</b> "x" < 3\nline 2 ');
  const stored = await prisma.comment.findUniqueOrThrow({
    where: { id: comment.id },
  });
  expect(stored.content).toBe('Fish & chips <b>a</b> "x" < 3\nline 2');

  await expect(write("  ")).rejects.toMatchObject({ status: 400 });
});
