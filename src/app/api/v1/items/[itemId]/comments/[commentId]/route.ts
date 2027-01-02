import { type NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { presentsCurrentShareToken } from "@/lib/collaboration/transport-policy";
import { prisma } from "@/lib/db";
import { SHARE_TOKEN_PARAM } from "@/lib/embeds/assets";
import { z } from "zod";

import { withApiHandler } from "@/lib/api/route-handler";
import {
  notFoundError,
  forbiddenError,
  unauthorizedError,
  ValidationError,
} from "@/lib/errors";

// const _logger = createLogger('comments-api');

const updateCommentSchema = z.object({
  // Plain text: stored as typed (trimmed) and only ever rendered as text.
  content: z
    .string()
    .trim()
    .min(1, "Comment cannot be empty")
    .max(5000, "Comment too long"),
});

const commentUserSelect = {
  id: true,
  name: true,
  image: true,
} as const;

interface RouteContext {
  params: Promise<{ itemId: string; commentId: string }>;
}

async function getCommentWithAccess(
  commentId: string,
  itemId: string,
  userId: string,
  shareToken: string | null = null,
) {
  const comment = await prisma.comment.findUnique({
    where: { id: commentId },
    include: {
      // Only what the access check reads: no item content, canvas row or
      // share emails, and no BigInt columns that JSON cannot serialize.
      item: {
        select: {
          deletedAt: true,
          canvas: {
            select: {
              userId: true,
              isPublic: true,
              shareToken: true,
              deletedAt: true,
              shares: { select: { recipientId: true, role: true } },
            },
          },
        },
      },
      user: {
        select: commentUserSelect,
      },
    },
  });

  if (
    !comment ||
    comment.deletedAt ||
    comment.itemId !== itemId ||
    comment.item.deletedAt ||
    comment.item.canvas.deletedAt
  ) {
    throw notFoundError("Comment", commentId);
  }
  if (comment.item.deletedAt) {
    throw notFoundError("Item", itemId);
  }

  // Access follows the caller's current canvas access; authorship alone
  // grants nothing once a share is removed or downgraded.
  const isOwner = comment.item.canvas.userId === userId;
  const isAuthor = comment.userId === userId;
  const share = comment.item.canvas.shares.find(
    (entry) => entry.recipientId === userId,
  );

  if (
    !isOwner &&
    !share &&
    !presentsCurrentShareToken(comment.item.canvas, shareToken)
  ) {
    throw forbiddenError();
  }

  const canWrite =
    isOwner || (!!share && ["COMMENT", "EDIT"].includes(share.role));

  return { comment, isOwner, isAuthor, canWrite };
}

type CommentWithAccess = Awaited<
  ReturnType<typeof getCommentWithAccess>
>["comment"];

// The same per-comment shape the list endpoint returns: the comment's own
// columns plus the author's public fields.
function toCommentDto(comment: CommentWithAccess) {
  return {
    id: comment.id,
    itemId: comment.itemId,
    userId: comment.userId,
    content: comment.content,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
    deletedAt: comment.deletedAt,
    user: comment.user,
  };
}

export const GET = withApiHandler(
  async (req: NextRequest, { params }: RouteContext) => {
    const session = await auth();
    if (!session?.user?.id) {
      throw unauthorizedError();
    }

    const { commentId, itemId } = await params;

    const { comment } = await getCommentWithAccess(
      commentId,
      itemId,
      session.user.id,
      new URL(req.url).searchParams.get(SHARE_TOKEN_PARAM),
    );

    return NextResponse.json(toCommentDto(comment));
  },
);

export const PATCH = withApiHandler(
  async (req: NextRequest, { params }: RouteContext) => {
    const session = await auth();
    if (!session?.user?.id) {
      throw unauthorizedError();
    }
    const { itemId, commentId } = await params;

    const body = await req.json();
    const validation = updateCommentSchema.safeParse(body);
    if (!validation.success) {
      throw new ValidationError(
        validation.error.issues[0]?.message || "Validation error",
      );
    }

    const { comment, isAuthor, canWrite } = await getCommentWithAccess(
      commentId,
      itemId,
      session.user.id,
    );

    if (!isAuthor || !canWrite) {
      throw forbiddenError();
    }

    const updated = await prisma.comment.update({
      where: { id: comment.id },
      data: {
        content: validation.data.content,
      },
      include: {
        user: {
          select: commentUserSelect,
        },
      },
    });

    return NextResponse.json(updated);
  },
);

export const DELETE = withApiHandler(
  async (_req: NextRequest, { params }: RouteContext) => {
    const session = await auth();
    if (!session?.user?.id) {
      throw unauthorizedError();
    }
    const { itemId, commentId } = await params;

    const { comment, isOwner, isAuthor, canWrite } = await getCommentWithAccess(
      commentId,
      itemId,
      session.user.id,
    );

    if (!isOwner && !(isAuthor && canWrite)) {
      throw forbiddenError();
    }

    await prisma.comment.update({
      where: { id: comment.id },
      data: {
        deletedAt: new Date(),
      },
    });

    return NextResponse.json({ success: true });
  },
);
