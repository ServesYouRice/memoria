import { NextResponse } from "next/server";
import {
  requireAuth,
  requireCanvasOwnership,
  requireCanvasAccess,
} from "@/lib/api/auth";
import { prisma } from "@/lib/db";
import { z } from "zod";
import { ForbiddenError, NotFoundError } from "@/lib/errors";
import { invalidateCanvasCache } from "@/lib/cache/canvas-cache";
import { withApiHandler } from "@/lib/api/route-handler";
import { ActivityType, logActivity } from "@/lib/activity";
import {
  canvasAccessCounts,
  toCanvasAccessSummary,
} from "@/lib/sharing/access-summary";

const updateCanvasSchema = z
  .object({
    name: z.string().min(1).max(255).optional(),
    defaultViewport: z
      .object({
        zoomLevel: z.number().min(0.1).max(5),
        panX: z.number().finite(),
        panY: z.number().finite(),
      })
      .strict()
      .optional(),
    workspaceId: z.string().cuid().nullable().optional(),
  })
  .strict();

interface RouteContext {
  params: Promise<{ canvasId: string }>;
}

export const GET = withApiHandler(
  async (_request: Request, { params }: RouteContext) => {
    const { userId, email } = await requireAuth();
    const { canvasId } = await params;

    // Verify canvas access (ownership or share)
    await requireCanvasAccess(canvasId, userId, email, "VIEW");

    // Item pages are loaded by the dedicated, paginated item endpoint. Do not
    // duplicate the full canvas payload in this metadata request.
    const canvasData = await prisma.canvas.findUnique({
      where: { id: canvasId, deletedAt: null },
      select: {
        id: true,
        name: true,
        userId: true,
        workspaceId: true,
        zoomLevel: true,
        panX: true,
        panY: true,
        thumbnailKey: true,
        thumbnailRevision: true,
        isPublic: true,
        isTemplate: true,
        templateDescription: true,
        templateCategory: true,
        shareToken: true,
        createdAt: true,
        updatedAt: true,
        _count: canvasAccessCounts(),
      },
    });
    if (!canvasData) {
      throw new NotFoundError("Canvas not found");
    }

    const isOwner = canvasData.userId === userId;

    // Fetch user-specific share info (always fresh)
    const shares = await prisma.canvasShare.findMany({
      where: isOwner
        ? { canvasId }
        : {
            canvasId,
            recipientId: userId,
          },
      select: {
        id: true,
        role: true,
        createdAt: true,
      },
    });

    // Return combined response with role-specific redactions
    return NextResponse.json({
      id: canvasData.id,
      name: canvasData.name,
      userId: canvasData.userId,
      workspaceId: canvasData.workspaceId,
      zoomLevel: canvasData.zoomLevel,
      panX: canvasData.panX,
      panY: canvasData.panY,
      thumbnailKey: canvasData.thumbnailKey,
      thumbnailRevision: canvasData.thumbnailRevision.toString(),
      isPublic: canvasData.isPublic,
      isTemplate: canvasData.isTemplate,
      templateDescription: canvasData.templateDescription,
      templateCategory: canvasData.templateCategory,
      shareToken: isOwner ? canvasData.shareToken : null,
      createdAt: canvasData.createdAt.toISOString(),
      updatedAt: canvasData.updatedAt.toISOString(),
      shares,
      access: isOwner ? toCanvasAccessSummary(canvasData._count) : null,
      accessLevel: isOwner ? "OWNER" : shares[0]?.role || "VIEW",
    });
  },
);

export const PATCH = withApiHandler(
  async (request: Request, { params }: RouteContext) => {
    const { userId } = await requireAuth();
    const { canvasId } = await params;

    // Verify canvas ownership
    await requireCanvasOwnership(canvasId, userId);

    // Parse and validate request body
    const body = await request.json();
    const validatedData = updateCanvasSchema.parse(body);
    const { defaultViewport, ...canvasFields } = validatedData;

    if (validatedData.workspaceId) {
      const workspace = await prisma.workspace.findFirst({
        where: {
          id: validatedData.workspaceId,
          userId,
        },
        select: { id: true },
      });

      if (!workspace) {
        throw new NotFoundError("Workspace not found");
      }
    }

    const changesCanvas = Object.values(canvasFields).some(
      (value) => value !== undefined,
    );
    if (defaultViewport && !changesCanvas) {
      // Panning and zooming is not an edit: a raw write leaves `updatedAt`,
      // which Prisma would move, so "newest edit first" keeps its order.
      await prisma.$executeRaw`
        UPDATE "Canvas" SET "zoomLevel" = ${defaultViewport.zoomLevel},
          "panX" = ${defaultViewport.panX}, "panY" = ${defaultViewport.panY}
        WHERE "id" = ${canvasId} AND "deletedAt" IS NULL
      `;
    }
    const updatedCanvas =
      defaultViewport && !changesCanvas
        ? await prisma.canvas.findUnique({
            where: { id: canvasId, deletedAt: null },
          })
        : await prisma.canvas.update({
            where: { id: canvasId, deletedAt: null },
            data: { ...canvasFields, ...(defaultViewport || {}) },
          });
    if (!updatedCanvas) throw new NotFoundError("Canvas not found");

    // Invalidate cache
    await invalidateCanvasCache(canvasId);

    // Saving the viewport (after every pan or zoom) is not an edit anyone
    // needs in the activity feed; renames and workspace moves are.
    if (changesCanvas) {
      await logActivity({
        userId,
        type: ActivityType.CANVAS_UPDATED,
        canvasId,
        canvasName: updatedCanvas.name,
      });
    }

    return NextResponse.json({
      ...updatedCanvas,
      thumbnailRevision: updatedCanvas.thumbnailRevision.toString(),
    });
  },
);

export const DELETE = withApiHandler(
  async (_request: Request, { params }: RouteContext) => {
    const { userId } = await requireAuth();
    const { canvasId } = await params;

    // Verify canvas ownership
    await requireCanvasOwnership(canvasId, userId);

    // Move the canvas to Trash (IMP-132). Nothing is purged now: the trash
    // sweep calls `purgeCanvas` once the retention window has passed.
    const deletedCanvas = await prisma.$transaction(async (tx) => {
      const trashed = await tx.canvas.updateMany({
        where: { id: canvasId, userId, deletedAt: null },
        data: { deletedAt: new Date(), deletedById: userId },
      });
      if (trashed.count !== 1) {
        throw new ForbiddenError("Canvas not found or access denied");
      }
      return tx.canvas.findUniqueOrThrow({
        where: { id: canvasId },
        select: { name: true },
      });
    });

    // Invalidate cache
    await invalidateCanvasCache(canvasId);

    await logActivity({
      userId,
      type: ActivityType.CANVAS_DELETED,
      canvasId,
      canvasName: deletedCanvas.name,
    });

    return NextResponse.json(
      { message: "Canvas moved to Trash", trashed: true },
      { status: 200 },
    );
  },
);
