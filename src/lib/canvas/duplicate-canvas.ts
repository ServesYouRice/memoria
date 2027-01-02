import {
  ItemType,
  UploadAssetStatus,
  type Prisma,
  type PrismaClient,
} from "@/generated/prisma/client";
import { lockCanvasForMutation } from "@/lib/canvas/mutation-lock";
import { readCurrentCanvasDocument } from "@/lib/collaboration/sync/store";
import { readAllItemStates } from "@/lib/collaboration/sync/document-items";
import { recordCanvasItemEventsBatch } from "@/lib/collaboration/committed-events";
import { reserveUploadCopy } from "@/lib/uploads/copy-upload";
import { itemUploadId, withItemUpload } from "@/lib/uploads/item-upload";
import { assertCanvasCapacity } from "@/lib/policy/capacity";
import { LAUNCH_LIMITS } from "@/lib/policy/launch-limits";
import { parseCanvasItemContent } from "@/lib/validation/canvas-item";
import { lockUploadQuotas } from "@/lib/uploads/lifecycle";
import { newItemId } from "@/lib/canvas-formats/import-canvas";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { enqueuePdfReads } from "@/lib/pdf/pdf-items";

/**
 * "Duplicate canvas" (IMP-098). The owner gets a private copy of every live
 * item, in the same place, with attached arrows joined to the copied items.
 * Shares, comments, versions and embeds stay with the original. Each picture
 * gets its own upload in the copy, charged to the owner's storage, and an
 * outbox job copies the stored file, so the copy keeps its pictures when the
 * original is deleted. PDF cards (IMP-113) get their own copy of the file
 * the same way, and their text is read again for the copy.
 */

export function copyName(name: string) {
  return `Copy of ${name}`.slice(0, 255);
}

export async function duplicateCanvas(
  prisma: PrismaClient,
  input: { userId: string; canvasId: string; name?: string },
) {
  return prisma.$transaction(
    async (tx) => {
      await lockUploadQuotas(tx, [input.userId]);
      await lockCanvasForMutation(tx, input.canvasId);
      const source = await tx.canvas.findFirst({
        where: {
          id: input.canvasId,
          userId: input.userId,
          isTemplate: false,
          deletedAt: null,
        },
        select: {
          id: true,
          name: true,
          zoomLevel: true,
          panX: true,
          panY: true,
          workspaceId: true,
        },
      });
      if (!source) throw new NotFoundError("Canvas not found.");
      await assertCanvasCapacity(tx, input.userId);

      // The live document holds co-edited note text; rows say what is live.
      const live = await tx.canvasItem.findMany({
        where: { canvasId: source.id, deletedAt: null },
        select: { id: true },
      });
      if (live.length > LAUNCH_LIMITS.itemsPerCanvas)
        throw new ValidationError(
          `This canvas has more than ${LAUNCH_LIMITS.itemsPerCanvas} items and cannot be copied.`,
        );
      const liveIds = new Set(live.map((row) => row.id));
      const document = await readCurrentCanvasDocument(tx, source.id);
      const states = readAllItemStates(document)
        .filter((state) => liveIds.has(state.id))
        .sort((a, b) => a.zIndex - b.zIndex || a.id.localeCompare(b.id));
      document.destroy();

      const copy = await tx.canvas.create({
        data: {
          name: input.name?.trim() || copyName(source.name),
          userId: input.userId,
          zoomLevel: source.zoomLevel,
          panX: source.panX,
          panY: source.panY,
          workspaceId: source.workspaceId,
        },
      });

      const newIds = new Map(states.map((state) => [state.id, newItemId()]));

      // Pictures and PDFs uploaded to this canvas get their own upload in
      // the copy.
      const pictureIds = new Set<string>();
      for (const state of states) {
        const id = itemUploadId(state.type, state.content);
        if (id) pictureIds.add(id);
      }
      const assets = pictureIds.size
        ? await tx.uploadAsset.findMany({
            where: {
              id: { in: [...pictureIds] },
              canvasId: source.id,
              status: UploadAssetStatus.ACTIVE,
            },
            orderBy: { id: "asc" },
          })
        : [];
      const copiedAsset = new Map<string, string>();
      for (const asset of assets) {
        copiedAsset.set(
          asset.id,
          await reserveUploadCopy(tx, asset, {
            userId: input.userId,
            canvasId: copy.id,
          }),
        );
      }

      const rows: Prisma.CanvasItemCreateManyInput[] = [];
      for (const state of states) {
        let content = { ...(state.content as Record<string, unknown>) };
        if (state.type === ItemType.ARROW) {
          for (const end of ["startItemId", "endItemId"] as const) {
            const mapped =
              typeof content[end] === "string"
                ? newIds.get(content[end] as string)
                : undefined;
            if (mapped) content[end] = mapped;
            else delete content[end];
          }
        }
        const uploadId = itemUploadId(state.type, content);
        const target = uploadId ? copiedAsset.get(uploadId) : undefined;
        if (target) content = withItemUpload(state.type, content, target);
        rows.push({
          id: newIds.get(state.id)!,
          canvasId: copy.id,
          type: state.type,
          positionX: state.positionX,
          positionY: state.positionY,
          width: state.width,
          height: state.height,
          zIndex: state.zIndex,
          tags: state.tags,
          content: parseCanvasItemContent(state.type, content, {
            allowEmptyNote: true,
          }) as Prisma.InputJsonValue,
          createdById: input.userId,
          updatedById: input.userId,
        });
      }
      const items = rows.length
        ? await tx.canvasItem.createManyAndReturn({
            data: rows,
            select: { id: true, version: true, type: true },
          })
        : [];
      await enqueuePdfReads(tx, items);
      await recordCanvasItemEventsBatch(
        tx,
        items.map((item) => ({
          canvasId: copy.id,
          actorId: input.userId,
          itemId: item.id,
          version: item.version,
          operation: "created" as const,
        })),
      );
      return {
        id: copy.id,
        name: copy.name,
        itemCount: items.length,
        pictureCount: copiedAsset.size,
      };
    },
    { maxWait: 5_000, timeout: 30_000 },
  );
}
