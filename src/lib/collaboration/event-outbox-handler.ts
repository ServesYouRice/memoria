import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import type { OutboxHandler } from "@/lib/outbox/types";
import { getRedisClient } from "@/lib/cache/redis-client";
import { canvasChannel } from "./channels";
import { toCommittedEventEnvelope } from "./committed-events";
import {
  placementCanvasIds,
  publishPlacementChanged,
} from "@/lib/placements/placements";

type Publish = (channel: string, message: string) => Promise<unknown>;

async function publishToRedis(channel: string, message: string) {
  const redis = getRedisClient();
  if (redis) return redis.publish(channel, message);
  // Development without Redis has no subscriber on any channel, so there is
  // nobody to tell; failing would only pile up dead letters. Production, and a
  // Redis that is configured but unusable, still fail so the job is retried.
  if (!process.env.REDIS_URL && process.env.NODE_ENV !== "production") return;
  throw new Error("Redis is unavailable for committed event fanout.");
}

const payloadSchema = z.object({ eventId: z.string().cuid() }).strict();

export function createCanvasEventHandler(
  prisma: PrismaClient,
  publish: Publish = publishToRedis,
): OutboxHandler {
  return async (job) => {
    const { eventId } = payloadSchema.parse(job.payload);
    const event = await prisma.canvasEvent.findUnique({
      where: { id: eventId },
    });
    // Restores fan out through createCanvasRestoreEventHandler.
    if (!event || event.operation === "restored") return;
    await publish(
      canvasChannel(event.canvasId),
      JSON.stringify({
        type: "event",
        canvasId: event.canvasId,
        instanceId: `outbox:${job.id}`,
        payload: toCommittedEventEnvelope(event),
        timestamp: Date.now(),
      }),
    );
    // IMP-109: canvases that also show this item read it again.
    const elsewhere = await placementCanvasIds(prisma, event.entityId);
    if (elsewhere.length > 0)
      await publishPlacementChanged(elsewhere, event.entityId, publish);
  };
}

export function createCanvasRestoreEventHandler(
  prisma: PrismaClient,
  publish: Publish = publishToRedis,
): OutboxHandler {
  return async (job) => {
    const { eventId } = payloadSchema.parse(job.payload);
    const event = await prisma.canvasEvent.findUnique({
      where: { id: eventId },
    });
    if (!event || event.operation !== "restored") return;
    await publish(
      canvasChannel(event.canvasId),
      JSON.stringify({
        type: "message",
        canvasId: event.canvasId,
        payload: {
          type: "canvas-restore-required",
          restoreRevision: event.entityVersion,
          cursor: event.sequence.toString(),
        },
        instanceId: `outbox:${job.id}`,
        timestamp: Date.now(),
      }),
    );
    // IMP-109: items of this canvas shown elsewhere may have changed too.
    const shown = await prisma.itemPlacement.findMany({
      where: { item: { canvasId: event.canvasId } },
      select: { canvasId: true },
      distinct: ["canvasId"],
    });
    if (shown.length > 0)
      await publishPlacementChanged(
        shown.map((row) => row.canvasId),
        `restore:${event.canvasId}`,
        publish,
      );
  };
}
