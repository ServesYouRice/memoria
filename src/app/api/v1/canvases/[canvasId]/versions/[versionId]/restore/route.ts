import { type NextRequest, NextResponse } from "next/server";
import { CanvasVersionKind, ItemType } from "@/generated/prisma/client";
import { z } from "zod";
import { requireAuth, requireCanvasAccess } from "@/lib/api/auth";
import { prisma } from "@/lib/db";
import {
  ApiError,
  NotFoundError,
  ValidationError,
  errorResponse,
} from "@/lib/errors";
import { invalidateCanvasCache } from "@/lib/cache/canvas-cache";
import { LAUNCH_LIMITS } from "@/lib/policy/launch-limits";
import { lockCanvasForMutation } from "@/lib/canvas/mutation-lock";
import { parseCanvasItemContent } from "@/lib/validation/canvas-item";
import { enqueueOutboxJob } from "@/lib/outbox/enqueue";
import { captureCanvasSnapshot } from "@/lib/versions/snapshot";
import { VERSION_HISTORY_FULL } from "@/lib/versions/restore-error";

interface RouteContext {
  params: Promise<{ canvasId: string; versionId: string }>;
}

const paramsSchema = z.object({
  canvasId: z.string().min(1).max(128),
  versionId: z.string().min(1).max(128),
});

const snapshotItemSchema = z
  .object({
    id: z.string().cuid(),
    type: z.nativeEnum(ItemType),
    positionX: z.number().finite(),
    positionY: z.number().finite(),
    width: z.number().positive().finite(),
    height: z.number().positive().finite(),
    zIndex: z.number().int(),
    content: z.unknown(),
    tags: z.array(z.string()).max(20).default([]),
  })
  .strict()
  .passthrough();

const snapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    name: z.string().min(1).max(255).optional(),
    zoomLevel: z.number().min(0.1).max(5).optional(),
    panX: z.number().finite().optional(),
    panY: z.number().finite().optional(),
    items: z.array(snapshotItemSchema).max(LAUNCH_LIMITS.itemsPerCanvas),
  })
  .passthrough();

// `keepCurrent: false` restores without first saving the state it replaces;
// the client sends it only after the person chose that (IMP-160).
const restoreBodySchema = z
  .object({ keepCurrent: z.boolean().default(true) })
  .strict();

async function readRestoreBody(request: NextRequest) {
  const text = await request.text();
  let body: unknown = {};
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new ValidationError("Send the restore options as JSON.");
    }
  }
  return restoreBodySchema.parse(body);
}

function cannotKeepCurrent(detail: string): never {
  throw new ApiError(
    409,
    `https://memoria.local/errors/${VERSION_HISTORY_FULL}`,
    "Current state not saved",
    detail,
    { code: VERSION_HISTORY_FULL },
  );
}

export async function POST(request: NextRequest, { params }: RouteContext) {
  try {
    const { userId, email } = await requireAuth();
    const { canvasId, versionId } = paramsSchema.parse(await params);
    const { keepCurrent } = await readRestoreBody(request);
    const result = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '10000ms'");
        await lockCanvasForMutation(tx, canvasId);
        // Owners and editors may restore; viewers and commenters may not.
        await requireCanvasAccess(canvasId, userId, email, "EDIT", tx);
        const [canvas, version] = await Promise.all([
          tx.canvas.findUnique({
            where: { id: canvasId },
            select: { name: true },
          }),
          tx.canvasVersion.findFirst({ where: { id: versionId, canvasId } }),
        ]);
        if (!canvas) throw new NotFoundError("Canvas not found");
        if (!version) throw new NotFoundError("Version not found");
        const serialized = JSON.stringify(version.snapshot);
        if (
          Buffer.byteLength(serialized, "utf8") >
          LAUNCH_LIMITS.versionSnapshotBytes
        ) {
          throw new ValidationError(
            "Version exceeds the supported restore byte limit",
          );
        }
        const snapshot = snapshotSchema.parse(version.snapshot);
        const seen = new Set<string>();
        const snapshotRows = snapshot.items.map((item) => {
          if (seen.has(item.id))
            throw new ValidationError("Version contains duplicate item IDs");
          seen.add(item.id);
          return {
            ...item,
            // Co-edited notes may be stored empty (IMP-042).
            content: parseCanvasItemContent(item.type, item.content, {
              allowEmptyNote: true,
            }),
          };
        });
        // A card that was moved to another canvas since stays there: item ids
        // are global, and a restore never takes a card out of another canvas.
        // The answer gives only how many were left out, not where they are.
        const movedIds = new Set(
          snapshotRows.length
            ? (
                await tx.canvasItem.findMany({
                  where: {
                    id: { in: snapshotRows.map((item) => item.id) },
                    canvasId: { not: canvasId },
                  },
                  select: { id: true },
                })
              ).map((item) => item.id)
            : [],
        );
        const rows = snapshotRows.filter((item) => !movedIds.has(item.id));
        const ids = rows.map((item) => item.id);
        const rowsJson = JSON.stringify(rows);

        // Save the state being replaced as a manual version before anything
        // changes, so a restore can be undone. A full history is never made
        // room for by deleting a saved version (IMP-160).
        if (keepCurrent) {
          let current;
          try {
            current = await captureCanvasSnapshot(tx, canvasId);
          } catch (error) {
            if (!(error instanceof ValidationError)) throw error;
            cannotKeepCurrent(
              "This canvas is too large to save before restoring. Export it to keep a copy, or restore without saving it.",
            );
          }
          if (
            current.itemCount > 0 &&
            current.contentHash !== version.contentHash
          ) {
            // The canvas mutation lock above also serializes manual saves.
            const manualCount = await tx.canvasVersion.count({
              where: { canvasId, kind: CanvasVersionKind.MANUAL },
            });
            if (manualCount >= LAUNCH_LIMITS.versionsPerCanvas)
              cannotKeepCurrent(
                `Version history is full (${LAUNCH_LIMITS.versionsPerCanvas} saved versions), so the current state cannot be saved first. Export the canvas to keep a copy, or restore without saving it.`,
              );
            await tx.canvasVersion.create({
              data: {
                canvasId,
                kind: CanvasVersionKind.MANUAL,
                createdById: userId,
                contentHash: current.contentHash,
                name: `Before restoring ${version.name}`.slice(0, 255),
                snapshot: current.snapshot,
                yjsState: current.yjsState,
              },
            });
          }
        }

        await tx.$executeRaw`
        WITH input AS (
          SELECT * FROM jsonb_to_recordset(${rowsJson}::jsonb) AS value(
            "id" text, "type" text, "positionX" double precision,
            "positionY" double precision, "width" double precision,
            "height" double precision, "zIndex" integer, "content" jsonb, "tags" jsonb
          )
        )
        UPDATE "CanvasItem" item SET
          "type" = input."type"::"ItemType", "positionX" = input."positionX",
          "positionY" = input."positionY", "width" = input."width", "height" = input."height",
          "zIndex" = input."zIndex", "content" = input."content",
          "tags" = ARRAY(SELECT jsonb_array_elements_text(input."tags")),
          "deletedAt" = NULL, "deletedById" = NULL, "archivedAt" = NULL, "updatedById" = ${userId},
          "version" = item."version" + 1, "updatedAt" = NOW()
        FROM input WHERE item."id" = input."id" AND item."canvasId" = ${canvasId}
      `;
        await tx.$executeRaw`
        WITH input AS (
          SELECT * FROM jsonb_to_recordset(${rowsJson}::jsonb) AS value(
            "id" text, "type" text, "positionX" double precision,
            "positionY" double precision, "width" double precision,
            "height" double precision, "zIndex" integer, "content" jsonb, "tags" jsonb
          )
        )
        INSERT INTO "CanvasItem" (
          "id", "canvasId", "type", "positionX", "positionY", "width", "height",
          "zIndex", "content", "tags", "version", "createdById", "updatedById", "createdAt", "updatedAt"
        )
        SELECT input."id", ${canvasId}, input."type"::"ItemType", input."positionX",
          input."positionY", input."width", input."height", input."zIndex", input."content",
          ARRAY(SELECT jsonb_array_elements_text(input."tags")), 1, ${userId}, ${userId}, NOW(), NOW()
        FROM input WHERE NOT EXISTS (SELECT 1 FROM "CanvasItem" existing WHERE existing."id" = input."id")
      `;
        await tx.canvasItem.updateMany({
          where: {
            canvasId,
            ...(ids.length ? { id: { notIn: ids } } : {}),
            deletedAt: null,
          },
          data: {
            deletedAt: new Date(),
            deletedById: userId,
            // A normal delete is never an archive (only live rows match).
            archivedAt: null,
            updatedById: userId,
            version: { increment: 1 },
          },
        });
        const restoredCanvas = await tx.canvas.update({
          where: { id: canvasId },
          data: {
            name: snapshot.name ?? canvas.name,
            zoomLevel: snapshot.zoomLevel ?? 1,
            panX: snapshot.panX ?? 0,
            panY: snapshot.panY ?? 0,
            restoreRevision: { increment: 1 },
          },
          select: { restoreRevision: true },
        });
        const event = await tx.canvasEvent.create({
          data: {
            canvasId,
            actorId: userId,
            entityId: canvasId,
            entityVersion: restoredCanvas.restoreRevision,
            operation: "restored",
          },
        });
        await enqueueOutboxJob(tx, {
          type: "canvas.restore.publish",
          payload: { eventId: event.id },
          dedupeKey: `canvas.restore.publish:${event.id}`,
        });
        return {
          restoreRevision: restoredCanvas.restoreRevision,
          movedItemCount: movedIds.size,
        };
      },
      { maxWait: 5_000, timeout: 15_000 },
    );
    await invalidateCanvasCache(canvasId);
    return NextResponse.json({
      success: true,
      restoreRevision: result.restoreRevision,
      movedItemCount: result.movedItemCount,
    });
  } catch (error) {
    return errorResponse(error, request.url);
  }
}
