import { createHash } from "crypto";
import {
  AgentActionKind,
  AgentActionStatus,
  ChangeSetStatus,
  ItemEntityLinkType,
  Prisma,
  SuggestionStatus,
  WorkspaceCheckpointActorType,
  type CanvasItem as PrismaCanvasItem,
  type SuggestionKind,
} from "@/generated/prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "@/lib/errors";
import {
  DEFAULT_SUGGESTION_TTL_DAYS,
  AGENT_CAPABILITY_RUNGS,
} from "@/lib/agents/constants";
import { parseCanvasItemContent } from "@/lib/validation/canvas-item";
import { ItemType } from "@/types/canvas";
import { lockCanvasForMutation } from "@/lib/canvas/mutation-lock";
import { moveItemUploads } from "@/lib/uploads/lifecycle";
import { purgeCanvas } from "@/lib/canvas/purge-canvas";
import {
  LinkEndpointError,
  arrowsForLink,
  createLinkArrow,
} from "@/lib/canvas/arrow-links";
import {
  recordCanvasItemEvent,
  recordCanvasItemEventsBatch,
} from "@/lib/collaboration/committed-events";
import { assertCanvasItemCapacity } from "@/lib/policy/capacity";
import { ARCHIVE_OPERATION, revertArchivedItem } from "@/lib/services/archive";
import { assertCanvasScope } from "@/lib/agents/policy";
import {
  completeClaimedSuggestionTx,
  heldClaimWhere,
  interruptedClaimWhere,
  isInterruptedClaim,
  payloadWithClaim,
  type SuggestionClaim,
} from "@/lib/agents/suggestion-claim";
import { requirePollsEnabled } from "@/lib/polls/availability";

function toJsonValue(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function buildRequestFingerprint(payload: unknown) {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

const agentItemSchema = z.object({
  type: z.nativeEnum(ItemType),
  positionX: z.number().finite(),
  positionY: z.number().finite(),
  width: z.number().positive().finite(),
  height: z.number().positive().finite(),
  zIndex: z.number().int().min(0),
  content: z.unknown(),
  tags: z.array(z.string().min(1).max(64)).default([]),
});

export interface ActorContext {
  userId: string;
  agentProfileId: string;
  integrationAccountId?: string | null;
  modelCredentialId?: string | null;
  /** The claimed suggestion this write carries out; it commits EXECUTED. */
  claimedSuggestionId?: string | null;
}

export interface AgentItemWriteData {
  type: ItemType;
  positionX: number;
  positionY: number;
  width: number;
  height: number;
  zIndex: number;
  content: unknown;
  tags: string[];
}

export function normalizeAgentItemWriteData(
  input: unknown,
): AgentItemWriteData {
  const parsed = agentItemSchema.parse(input);
  // Agent writes honor the same launch gate as the REST item routes.
  requirePollsEnabled(parsed.type);

  return {
    ...parsed,
    content: parseCanvasItemContent(parsed.type, parsed.content),
  };
}

export function normalizeAgentItemWriteBatch(
  inputs: unknown[],
): AgentItemWriteData[] {
  return inputs.map((input) => normalizeAgentItemWriteData(input));
}

async function getOwnedCanvasTx(
  tx: Prisma.TransactionClient,
  userId: string,
  canvasId: string,
) {
  const canvas = await tx.canvas.findFirst({
    where: {
      id: canvasId,
      userId,
      deletedAt: null,
    },
    select: {
      id: true,
      name: true,
    },
  });

  if (!canvas) {
    throw new NotFoundError("Canvas not found.");
  }

  return canvas;
}

async function getCanvasItemScopeTx(
  tx: Prisma.TransactionClient,
  userId: string,
  itemId: string,
) {
  const item = await tx.canvasItem.findFirst({
    where: {
      id: itemId,
      deletedAt: null,
      canvas: {
        userId,
        deletedAt: null,
      },
    },
    select: {
      id: true,
      canvasId: true,
    },
  });

  if (!item) {
    throw new NotFoundError("Canvas item not found.");
  }

  return item;
}

async function getKnowledgeEntityScopeTx(
  tx: Prisma.TransactionClient,
  userId: string,
  entityId: string,
) {
  const entity = await tx.knowledgeEntity.findFirst({
    where: {
      id: entityId,
      userId,
    },
    select: {
      id: true,
      title: true,
      entityType: true,
      itemLinks: {
        select: {
          item: {
            select: {
              canvasId: true,
            },
          },
        },
      },
    },
  });

  if (!entity) {
    throw new NotFoundError("Knowledge entity not found.");
  }

  const canvasIds = Array.from(
    new Set(entity.itemLinks.map((link) => link.item.canvasId)),
  );

  if (canvasIds.length === 0) {
    throw new BadRequestError(
      "Knowledge entity has no source item scope and cannot be mutated.",
    );
  }

  return {
    ...entity,
    canvasIds,
  };
}

function getSharedCanvasId(
  sourceCanvasIds: string[],
  targetCanvasIds: string[],
): string {
  const targetCanvasSet = new Set(targetCanvasIds);
  const sharedCanvasId = sourceCanvasIds.find((canvasId) =>
    targetCanvasSet.has(canvasId),
  );

  if (!sharedCanvasId) {
    throw new BadRequestError(
      "Knowledge relations must stay within one shared canvas scope.",
    );
  }

  return sharedCanvasId;
}

/** Files a suggestion inside the caller's transaction (IMP-066 home boards). */
export async function createSuggestionRecordTx(
  tx: Prisma.TransactionClient,
  input: {
    actor: ActorContext;
    kind: SuggestionKind;
    summary: string;
    payload: unknown;
    rung: number;
    expiresAt?: Date;
  },
) {
  const expiresAt =
    input.expiresAt ||
    new Date(Date.now() + DEFAULT_SUGGESTION_TTL_DAYS * 24 * 60 * 60 * 1000);

  const suggestion = await tx.suggestion.create({
    data: {
      userId: input.actor.userId,
      agentProfileId: input.actor.agentProfileId,
      kind: input.kind,
      status: SuggestionStatus.OPEN,
      summary: input.summary,
      payload: toJsonValue(input.payload),
      expiresAt,
    },
  });

  const agentAction = await tx.agentAction.create({
    data: {
      userId: input.actor.userId,
      agentProfileId: input.actor.agentProfileId,
      integrationAccountId: input.actor.integrationAccountId ?? null,
      modelCredentialId: input.actor.modelCredentialId ?? null,
      kind: AgentActionKind.PROPOSE,
      rung: input.rung,
      status: AgentActionStatus.APPROVAL_REQUIRED,
      summary: input.summary,
      requestFingerprint: buildRequestFingerprint({
        summary: input.summary,
        payload: input.payload,
        kind: input.kind,
      }),
      metadata: toJsonValue({
        suggestionId: suggestion.id,
        payload: input.payload,
      }),
    },
  });

  return {
    agentAction,
    suggestion,
  };
}

async function completeChangeSetTx(
  tx: Prisma.TransactionClient,
  input: {
    actor: ActorContext;
    agentActionId: string;
    changeSetId: string;
  },
) {
  const completedAt = new Date();

  await tx.changeSet.update({
    where: { id: input.changeSetId },
    data: {
      status: ChangeSetStatus.COMPLETED,
      completedAt,
    },
  });

  await tx.agentAction.update({
    where: { id: input.agentActionId },
    data: {
      status: AgentActionStatus.COMPLETED,
    },
  });
  await completeClaimedSuggestionTx(tx, input.actor);
}

/**
 * Reads everything a canvas checkpoint stores, in one ownership-checked
 * canvas read. It takes no lock: a caller that needs the snapshot to match
 * the locked state compares canvasCheckpointFingerprint before and after.
 */
async function buildCanvasCheckpointSnapshot(
  tx: Prisma.TransactionClient,
  input: { userId: string; canvasId: string },
) {
  const canvas = await tx.canvas.findFirst({
    where: {
      id: input.canvasId,
      userId: input.userId,
      deletedAt: null,
    },
    select: {
      id: true,
      name: true,
      updatedAt: true,
      items: {
        where: {
          deletedAt: null,
        },
        orderBy: [{ zIndex: "asc" }, { createdAt: "asc" }],
        include: {
          comments: {
            where: {
              deletedAt: null,
            },
            orderBy: {
              createdAt: "asc",
            },
          },
        },
      },
    },
  });

  if (!canvas) {
    throw new NotFoundError("Canvas not found.");
  }

  const knowledgeEntities = await tx.knowledgeEntity.findMany({
    where: {
      userId: input.userId,
      itemLinks: {
        some: {
          item: {
            canvasId: input.canvasId,
          },
        },
      },
    },
    include: {
      itemLinks: true,
    },
    orderBy: {
      updatedAt: "desc",
    },
  });

  return {
    canvas,
    knowledgeEntities,
  };
}

/**
 * A cheap summary of what a checkpoint snapshot covers: counts and latest
 * update times of the canvas, its live items and comments, and their entity
 * links. Any write the snapshot would see changes at least one of them.
 */
async function canvasCheckpointFingerprint(
  tx: Prisma.TransactionClient,
  input: { userId: string; canvasId: string },
) {
  const liveItem = { canvasId: input.canvasId, deletedAt: null };
  const [canvas, items, comments, links, entities] = await Promise.all([
    tx.canvas.findFirst({
      where: { id: input.canvasId, userId: input.userId, deletedAt: null },
      select: { updatedAt: true },
    }),
    tx.canvasItem.aggregate({
      where: liveItem,
      _count: { _all: true },
      _max: { updatedAt: true },
    }),
    tx.comment.aggregate({
      where: { deletedAt: null, item: liveItem },
      _count: { _all: true },
      _max: { updatedAt: true },
    }),
    tx.itemEntityLink.aggregate({
      where: { item: { canvasId: input.canvasId } },
      _count: { _all: true },
      _max: { createdAt: true },
    }),
    tx.knowledgeEntity.aggregate({
      where: {
        userId: input.userId,
        itemLinks: { some: { item: { canvasId: input.canvasId } } },
      },
      _count: { _all: true },
      _max: { updatedAt: true },
    }),
  ]);
  return JSON.stringify([
    canvas?.updatedAt ?? null,
    items._count._all,
    items._max.updatedAt,
    comments._count._all,
    comments._max.updatedAt,
    links._count._all,
    links._max.createdAt,
    entities._count._all,
    entities._max.updatedAt,
  ]);
}

async function persistCanvasCheckpoint(
  tx: Prisma.TransactionClient,
  input: {
    actor: ActorContext;
    canvasId: string;
    reason: string;
    snapshot: Awaited<ReturnType<typeof buildCanvasCheckpointSnapshot>>;
  },
) {
  return tx.workspaceCheckpoint.create({
    data: {
      userId: input.actor.userId,
      scopeType: "canvas",
      scopeId: input.canvasId,
      // Ties the row to its canvas so deleting the canvas deletes it.
      canvasId: input.canvasId,
      snapshot: toJsonValue(input.snapshot),
      reason: input.reason,
      createdByActorType: WorkspaceCheckpointActorType.AGENT,
      createdByActorId: input.actor.agentProfileId,
    },
  });
}

async function createCanvasCheckpointTx(
  tx: Prisma.TransactionClient,
  input: {
    actor: ActorContext;
    canvasId: string;
    reason: string;
  },
) {
  const snapshot = await buildCanvasCheckpointSnapshot(tx, {
    userId: input.actor.userId,
    canvasId: input.canvasId,
  });
  return persistCanvasCheckpoint(tx, { ...input, snapshot });
}

export async function createSuggestionRecord(input: {
  actor: ActorContext;
  kind: SuggestionKind;
  summary: string;
  payload: unknown;
  rung: number;
  expiresAt?: Date;
}) {
  return prisma.$transaction(async (tx) => createSuggestionRecordTx(tx, input));
}

export async function createWorkspaceCheckpoint(input: {
  actor: ActorContext;
  canvasId: string;
  reason: string;
}) {
  return prisma.$transaction(async (tx) => createCanvasCheckpointTx(tx, input));
}

export async function createBulkCanvasItemSuggestion(input: {
  actor: ActorContext;
  canvasId: string;
  items: unknown[];
  summary: string;
  checkpointReason?: string;
}) {
  const normalizedItems = normalizeAgentItemWriteBatch(input.items);

  return prisma.$transaction(async (tx) => {
    const checkpoint = await createCanvasCheckpointTx(tx, {
      actor: input.actor,
      canvasId: input.canvasId,
      reason: input.checkpointReason || input.summary,
    });

    const suggestionRecord = await createSuggestionRecordTx(tx, {
      actor: input.actor,
      kind: "INTERNAL_ORGANIZATION",
      summary: input.summary,
      payload: {
        kind: "canvas-item-batch-create",
        canvasId: input.canvasId,
        items: normalizedItems,
        executionMode: "bulk",
        checkpointId: checkpoint.id,
      },
      rung: AGENT_CAPABILITY_RUNGS.BULK,
    });

    return {
      checkpoint,
      ...suggestionRecord,
    };
  });
}

export async function createCanvasItemWrite(input: {
  actor: ActorContext;
  canvasId: string;
  itemData: AgentItemWriteData;
  summary: string;
  rung?: number;
  actionKind?: AgentActionKind;
  /** Refuses the write under the canvas lock, before anything is stored. */
  assertLocked?: (tx: Prisma.TransactionClient) => Promise<void>;
  /** Extra writes that must commit with the item (e.g. its enrichment job). */
  afterCreate?: (
    tx: Prisma.TransactionClient,
    item: PrismaCanvasItem,
  ) => Promise<void>;
  /**
   * Chooses the item's position under the canvas lock, so concurrent writers
   * see each other's items (e.g. the next free Inbox slot). The positions in
   * itemData are then placeholders.
   */
  resolvePlacement?: (
    tx: Prisma.TransactionClient,
  ) => Promise<{ positionX: number; positionY: number }>;
}) {
  const validatedItem = normalizeAgentItemWriteData(input.itemData);

  return prisma.$transaction(async (tx) => {
    await lockCanvasForMutation(tx, input.canvasId);
    await getOwnedCanvasTx(tx, input.actor.userId, input.canvasId);
    await input.assertLocked?.(tx);
    await assertCanvasItemCapacity(tx, input.canvasId);
    const normalizedItem = input.resolvePlacement
      ? { ...validatedItem, ...(await input.resolvePlacement(tx)) }
      : validatedItem;

    const agentAction = await tx.agentAction.create({
      data: {
        userId: input.actor.userId,
        agentProfileId: input.actor.agentProfileId,
        integrationAccountId: input.actor.integrationAccountId ?? null,
        modelCredentialId: input.actor.modelCredentialId ?? null,
        kind: input.actionKind ?? AgentActionKind.WRITE,
        rung: input.rung ?? AGENT_CAPABILITY_RUNGS.WRITE_SINGLE,
        status: AgentActionStatus.RUNNING,
        summary: input.summary,
        requestFingerprint: buildRequestFingerprint({
          canvasId: input.canvasId,
          itemData: normalizedItem,
          summary: input.summary,
        }),
      },
    });

    const changeSet = await tx.changeSet.create({
      data: {
        userId: input.actor.userId,
        agentProfileId: input.actor.agentProfileId,
        agentActionId: agentAction.id,
        scopeType: "canvas",
        scopeId: input.canvasId,
        status: ChangeSetStatus.RUNNING,
        summary: input.summary,
      },
    });

    const item = await tx.canvasItem.create({
      data: {
        canvasId: input.canvasId,
        type: normalizedItem.type as any,
        positionX: normalizedItem.positionX,
        positionY: normalizedItem.positionY,
        width: normalizedItem.width,
        height: normalizedItem.height,
        zIndex: normalizedItem.zIndex,
        content: toJsonValue(normalizedItem.content),
        tags: normalizedItem.tags,
        version: 1,
        createdById: input.actor.userId,
        updatedById: input.actor.userId,
      },
    });
    await recordCanvasItemEvent(tx, {
      canvasId: input.canvasId,
      actorId: input.actor.userId,
      itemId: item.id,
      version: item.version,
      operation: "created",
    });

    await tx.changeRecord.create({
      data: {
        changeSetId: changeSet.id,
        targetType: "CanvasItem",
        targetId: item.id,
        operation: "CREATE",
        before: Prisma.JsonNull,
        after: toJsonValue(item),
        reversible: true,
      },
    });

    await completeChangeSetTx(tx, {
      actor: input.actor,
      agentActionId: agentAction.id,
      changeSetId: changeSet.id,
    });
    await input.afterCreate?.(tx, item);

    return { item, agentActionId: agentAction.id, changeSetId: changeSet.id };
  });
}

export async function createCanvasItemBatchWrite(input: {
  actor: ActorContext;
  canvasId: string;
  items: unknown[];
  summary: string;
  rung?: number;
  actionKind?: AgentActionKind;
  checkpointId?: string | null;
  checkpointReason?: string;
}) {
  const normalizedItems = normalizeAgentItemWriteBatch(input.items);
  const rung = input.rung ?? AGENT_CAPABILITY_RUNGS.WRITE_GROUP;

  if (normalizedItems.length === 0) {
    throw new BadRequestError("At least one item is required.");
  }

  return prisma.$transaction(async (tx) => {
    const scope = { userId: input.actor.userId, canvasId: input.canvasId };
    // A bulk write stores a checkpoint of the canvas as it is when locked.
    // Build it before the lock so the row lock is not held while every item
    // is loaded, then confirm under the lock that nothing changed meanwhile.
    const prebuilt =
      rung >= AGENT_CAPABILITY_RUNGS.BULK && !input.checkpointId
        ? {
            fingerprint: await canvasCheckpointFingerprint(tx, scope),
            snapshot: await buildCanvasCheckpointSnapshot(tx, scope),
          }
        : null;

    await lockCanvasForMutation(tx, input.canvasId);
    await getOwnedCanvasTx(tx, input.actor.userId, input.canvasId);
    await assertCanvasItemCapacity(tx, input.canvasId, normalizedItems.length);

    let checkpointId = input.checkpointId ?? null;
    if (rung >= AGENT_CAPABILITY_RUNGS.BULK) {
      if (checkpointId) {
        const checkpoint = await tx.workspaceCheckpoint.findFirst({
          where: {
            id: checkpointId,
            userId: input.actor.userId,
            scopeType: "canvas",
            scopeId: input.canvasId,
          },
          select: { id: true },
        });

        if (!checkpoint) {
          throw new NotFoundError(
            "Workspace checkpoint not found for this canvas.",
          );
        }
      } else {
        const unchanged =
          prebuilt !== null &&
          (await canvasCheckpointFingerprint(tx, scope)) ===
            prebuilt.fingerprint;
        const checkpoint = await persistCanvasCheckpoint(tx, {
          actor: input.actor,
          canvasId: input.canvasId,
          reason: input.checkpointReason || input.summary,
          snapshot:
            unchanged && prebuilt
              ? prebuilt.snapshot
              : await buildCanvasCheckpointSnapshot(tx, scope),
        });
        checkpointId = checkpoint.id;
      }
    }

    const agentAction = await tx.agentAction.create({
      data: {
        userId: input.actor.userId,
        agentProfileId: input.actor.agentProfileId,
        integrationAccountId: input.actor.integrationAccountId ?? null,
        modelCredentialId: input.actor.modelCredentialId ?? null,
        kind: input.actionKind ?? AgentActionKind.WRITE,
        rung,
        status: AgentActionStatus.RUNNING,
        summary: input.summary,
        requestFingerprint: buildRequestFingerprint({
          canvasId: input.canvasId,
          items: normalizedItems,
          summary: input.summary,
          checkpointId,
        }),
        metadata:
          checkpointId === null
            ? undefined
            : toJsonValue({
                checkpointId,
              }),
      },
    });

    const changeSet = await tx.changeSet.create({
      data: {
        userId: input.actor.userId,
        agentProfileId: input.actor.agentProfileId,
        agentActionId: agentAction.id,
        scopeType: "canvas",
        scopeId: input.canvasId,
        status: ChangeSetStatus.RUNNING,
        summary: input.summary,
      },
    });

    const createdItems = [];
    for (const itemData of normalizedItems) {
      const item = await tx.canvasItem.create({
        data: {
          canvasId: input.canvasId,
          type: itemData.type as any,
          positionX: itemData.positionX,
          positionY: itemData.positionY,
          width: itemData.width,
          height: itemData.height,
          zIndex: itemData.zIndex,
          content: toJsonValue(itemData.content),
          tags: itemData.tags,
          version: 1,
          createdById: input.actor.userId,
          updatedById: input.actor.userId,
        },
      });

      createdItems.push(item);
    }
    await recordCanvasItemEventsBatch(
      tx,
      createdItems.map((item) => ({
        canvasId: input.canvasId,
        actorId: input.actor.userId,
        itemId: item.id,
        version: item.version,
        operation: "created" as const,
      })),
    );

    await tx.changeRecord.createMany({
      data: createdItems.map((item) => ({
        changeSetId: changeSet.id,
        targetType: "CanvasItem",
        targetId: item.id,
        operation: "CREATE",
        before: Prisma.JsonNull,
        after: toJsonValue(item),
        reversible: true,
      })),
    });

    await completeChangeSetTx(tx, {
      actor: input.actor,
      agentActionId: agentAction.id,
      changeSetId: changeSet.id,
    });

    return {
      items: createdItems,
      checkpointId,
      agentActionId: agentAction.id,
      changeSetId: changeSet.id,
    };
  });
}

export async function createCanvasItemComment(input: {
  actor: ActorContext;
  itemId: string;
  content: string;
  summary: string;
}) {
  // Plain text, as a person's comment: stored as typed (trimmed) and only
  // ever rendered as text.
  const content = input.content.trim();
  if (!content) throw new BadRequestError("Comment cannot be empty");

  return prisma.$transaction(async (tx) => {
    const item = await getCanvasItemScopeTx(
      tx,
      input.actor.userId,
      input.itemId,
    );

    const agentAction = await tx.agentAction.create({
      data: {
        userId: input.actor.userId,
        agentProfileId: input.actor.agentProfileId,
        integrationAccountId: input.actor.integrationAccountId ?? null,
        modelCredentialId: input.actor.modelCredentialId ?? null,
        kind: AgentActionKind.COMMENT,
        rung: AGENT_CAPABILITY_RUNGS.COMMENT,
        status: AgentActionStatus.RUNNING,
        summary: input.summary,
        requestFingerprint: buildRequestFingerprint({
          itemId: input.itemId,
          content,
          summary: input.summary,
        }),
      },
    });

    const changeSet = await tx.changeSet.create({
      data: {
        userId: input.actor.userId,
        agentProfileId: input.actor.agentProfileId,
        agentActionId: agentAction.id,
        scopeType: "canvas",
        scopeId: item.canvasId,
        status: ChangeSetStatus.RUNNING,
        summary: input.summary,
      },
    });

    const comment = await tx.comment.create({
      data: {
        itemId: input.itemId,
        userId: input.actor.userId,
        content,
      },
    });

    await tx.changeRecord.create({
      data: {
        changeSetId: changeSet.id,
        targetType: "Comment",
        targetId: comment.id,
        operation: "CREATE",
        before: Prisma.JsonNull,
        after: toJsonValue(comment),
        reversible: true,
      },
    });

    await completeChangeSetTx(tx, {
      actor: input.actor,
      agentActionId: agentAction.id,
      changeSetId: changeSet.id,
    });

    return {
      comment,
      agentActionId: agentAction.id,
      changeSetId: changeSet.id,
    };
  });
}

export async function createKnowledgeEntityWrite(input: {
  actor: ActorContext;
  itemId: string;
  entityType: string;
  title: string;
  summary?: string;
  attributes?: unknown;
  sourceConfidence?: number;
}) {
  return prisma.$transaction(async (tx) => {
    const item = await getCanvasItemScopeTx(
      tx,
      input.actor.userId,
      input.itemId,
    );

    const agentAction = await tx.agentAction.create({
      data: {
        userId: input.actor.userId,
        agentProfileId: input.actor.agentProfileId,
        integrationAccountId: input.actor.integrationAccountId ?? null,
        modelCredentialId: input.actor.modelCredentialId ?? null,
        kind: AgentActionKind.WRITE,
        rung: AGENT_CAPABILITY_RUNGS.WRITE_SINGLE,
        status: AgentActionStatus.RUNNING,
        summary: `Create knowledge entity: ${input.title}`,
        requestFingerprint: buildRequestFingerprint(input),
      },
    });

    const changeSet = await tx.changeSet.create({
      data: {
        userId: input.actor.userId,
        agentProfileId: input.actor.agentProfileId,
        agentActionId: agentAction.id,
        scopeType: "canvas",
        scopeId: item.canvasId,
        status: ChangeSetStatus.RUNNING,
        summary: `Create knowledge entity: ${input.title}`,
      },
    });

    const knowledgeEntity = await tx.knowledgeEntity.create({
      data: {
        userId: input.actor.userId,
        entityType: input.entityType,
        title: input.title,
        summary: input.summary,
        attributes:
          input.attributes === undefined
            ? undefined
            : toJsonValue(input.attributes),
        sourceConfidence: input.sourceConfidence,
      },
    });

    const itemEntityLink = await tx.itemEntityLink.create({
      data: {
        itemId: input.itemId,
        knowledgeEntityId: knowledgeEntity.id,
        linkType: ItemEntityLinkType.SOURCE,
        confidence: input.sourceConfidence,
      },
    });

    await tx.changeRecord.createMany({
      data: [
        {
          changeSetId: changeSet.id,
          targetType: "KnowledgeEntity",
          targetId: knowledgeEntity.id,
          operation: "CREATE",
          before: Prisma.JsonNull,
          after: toJsonValue(knowledgeEntity),
          reversible: true,
        },
        {
          changeSetId: changeSet.id,
          targetType: "ItemEntityLink",
          targetId: itemEntityLink.id,
          operation: "CREATE",
          before: Prisma.JsonNull,
          after: toJsonValue(itemEntityLink),
          reversible: true,
        },
      ],
    });

    await completeChangeSetTx(tx, {
      actor: input.actor,
      agentActionId: agentAction.id,
      changeSetId: changeSet.id,
    });

    return {
      knowledgeEntity,
      itemEntityLink,
      agentActionId: agentAction.id,
      changeSetId: changeSet.id,
    };
  });
}

export async function createKnowledgeRelationWrite(input: {
  actor: ActorContext;
  sourceEntityId: string;
  targetEntityId: string;
  relationType: string;
  summary?: string;
  attributes?: unknown;
  confidence?: number;
}) {
  if (input.sourceEntityId === input.targetEntityId) {
    throw new BadRequestError(
      "Knowledge relations cannot target the same entity on both ends.",
    );
  }

  return prisma.$transaction(async (tx) => {
    const sourceEntity = await getKnowledgeEntityScopeTx(
      tx,
      input.actor.userId,
      input.sourceEntityId,
    );
    const targetEntity = await getKnowledgeEntityScopeTx(
      tx,
      input.actor.userId,
      input.targetEntityId,
    );

    const canvasId = getSharedCanvasId(
      sourceEntity.canvasIds,
      targetEntity.canvasIds,
    );

    const existingRelation = await tx.knowledgeRelation.findFirst({
      where: {
        sourceEntityId: input.sourceEntityId,
        targetEntityId: input.targetEntityId,
        relationType: input.relationType,
      },
      select: {
        id: true,
      },
    });

    if (existingRelation) {
      throw new BadRequestError("Knowledge relation already exists.");
    }

    const summary =
      input.summary ||
      `Create knowledge relation: ${sourceEntity.title} -[${input.relationType}]-> ${targetEntity.title}`;

    const agentAction = await tx.agentAction.create({
      data: {
        userId: input.actor.userId,
        agentProfileId: input.actor.agentProfileId,
        integrationAccountId: input.actor.integrationAccountId ?? null,
        modelCredentialId: input.actor.modelCredentialId ?? null,
        kind: AgentActionKind.WRITE,
        rung: AGENT_CAPABILITY_RUNGS.WRITE_SINGLE,
        status: AgentActionStatus.RUNNING,
        summary,
        requestFingerprint: buildRequestFingerprint(input),
      },
    });

    const changeSet = await tx.changeSet.create({
      data: {
        userId: input.actor.userId,
        agentProfileId: input.actor.agentProfileId,
        agentActionId: agentAction.id,
        scopeType: "canvas",
        scopeId: canvasId,
        status: ChangeSetStatus.RUNNING,
        summary,
      },
    });

    const knowledgeRelation = await tx.knowledgeRelation.create({
      data: {
        userId: input.actor.userId,
        sourceEntityId: input.sourceEntityId,
        targetEntityId: input.targetEntityId,
        relationType: input.relationType,
        summary: input.summary,
        attributes:
          input.attributes === undefined
            ? undefined
            : toJsonValue(input.attributes),
        confidence: input.confidence,
      },
    });

    await tx.changeRecord.create({
      data: {
        changeSetId: changeSet.id,
        targetType: "KnowledgeRelation",
        targetId: knowledgeRelation.id,
        operation: "CREATE",
        before: Prisma.JsonNull,
        after: toJsonValue(knowledgeRelation),
        reversible: true,
      },
    });

    await completeChangeSetTx(tx, {
      actor: input.actor,
      agentActionId: agentAction.id,
      changeSetId: changeSet.id,
    });

    return {
      knowledgeRelation,
      agentActionId: agentAction.id,
      changeSetId: changeSet.id,
    };
  });
}

async function readOwnedSuggestion(userId: string, suggestionId: string) {
  const suggestion = await prisma.suggestion.findFirst({
    where: { id: suggestionId, userId },
  });
  if (!suggestion) {
    throw new NotFoundError("Suggestion not found.");
  }
  return suggestion;
}

async function expireOpenSuggestion(userId: string, suggestionId: string) {
  await prisma.suggestion.updateMany({
    where: {
      id: suggestionId,
      userId,
      OR: [{ status: SuggestionStatus.OPEN }, interruptedClaimWhere()],
    },
    data: {
      status: SuggestionStatus.EXPIRED,
      actedAt: new Date(),
    },
  });
}

/**
 * Approval and rejection are compare-and-set transitions: the write only
 * applies while the row is still in an allowed source status, so a slow
 * request cannot move a running, EXECUTED or REJECTED suggestion back. An
 * interrupted run (suggestion-claim.ts) is open again to the owner: only
 * they can tell whether a webhook that may have arrived should be repeated.
 */
export async function approveSuggestion(input: {
  userId: string;
  suggestionId: string;
}) {
  const assertApprovable = async (
    suggestion: Awaited<ReturnType<typeof readOwnedSuggestion>>,
  ) => {
    if (
      suggestion.status !== SuggestionStatus.OPEN &&
      !isInterruptedClaim(suggestion)
    ) {
      throw new BadRequestError("Only open suggestions can be approved.");
    }
    if (suggestion.expiresAt <= new Date()) {
      await expireOpenSuggestion(input.userId, suggestion.id);
      throw new BadRequestError("This suggestion has expired.");
    }
  };

  await assertApprovable(
    await readOwnedSuggestion(input.userId, input.suggestionId),
  );

  const approved = await prisma.suggestion.updateMany({
    where: {
      id: input.suggestionId,
      userId: input.userId,
      OR: [{ status: SuggestionStatus.OPEN }, interruptedClaimWhere()],
      expiresAt: { gt: new Date() },
    },
    data: {
      status: SuggestionStatus.APPROVED,
      actedAt: new Date(),
    },
  });

  const current = await readOwnedSuggestion(input.userId, input.suggestionId);
  if (approved.count !== 1) {
    await assertApprovable(current);
    throw new BadRequestError("Only open suggestions can be approved.");
  }
  return current;
}

export async function rejectSuggestion(input: {
  userId: string;
  suggestionId: string;
}) {
  const rejectable: SuggestionStatus[] = [
    SuggestionStatus.OPEN,
    SuggestionStatus.APPROVED,
  ];
  const notRejectable = () =>
    new BadRequestError("Only open or approved suggestions can be rejected.");

  const suggestion = await readOwnedSuggestion(
    input.userId,
    input.suggestionId,
  );
  if (
    !rejectable.includes(suggestion.status) &&
    !isInterruptedClaim(suggestion)
  ) {
    throw notRejectable();
  }

  const rejected = await prisma.suggestion.updateMany({
    where: {
      id: input.suggestionId,
      userId: input.userId,
      OR: [{ status: { in: rejectable } }, interruptedClaimWhere()],
    },
    data: {
      status: SuggestionStatus.REJECTED,
      actedAt: new Date(),
    },
  });

  const current = await readOwnedSuggestion(input.userId, input.suggestionId);
  if (rejected.count !== 1) {
    throw notRejectable();
  }
  return current;
}

/** Marks the suggestion this claim holds EXECUTED; a no-op once it is. */
export async function markSuggestionExecuted(claim: SuggestionClaim) {
  return prisma.suggestion.updateMany({
    where: heldClaimWhere(claim),
    data: {
      status: SuggestionStatus.EXECUTED,
      actedAt: new Date(),
    },
  });
}

/**
 * Returns a claimed suggestion to APPROVED after its internal write failed
 * and rolled back. Conditional on this very claim, so it never revives a row
 * that finished or was rejected meanwhile, nor one a later run has claimed.
 */
export async function releaseSuggestionClaim(claim: SuggestionClaim) {
  return prisma.suggestion.updateMany({
    where: heldClaimWhere(claim),
    data: {
      status: SuggestionStatus.APPROVED,
      actedAt: new Date(),
    },
  });
}

export async function claimSuggestionForExecution(input: {
  userId: string;
  suggestionId: string;
}): Promise<SuggestionClaim> {
  const stored = await prisma.suggestion.findFirst({
    where: { id: input.suggestionId, userId: input.userId },
    select: { payload: true },
  });
  const claimedAt = new Date();
  const claimed = await prisma.suggestion.updateMany({
    where: {
      id: input.suggestionId,
      userId: input.userId,
      status: SuggestionStatus.APPROVED,
      expiresAt: { gt: new Date() },
    },
    data: {
      status: SuggestionStatus.EXECUTING,
      actedAt: claimedAt,
      payload: payloadWithClaim(stored?.payload, claimedAt),
    },
  });

  if (claimed.count !== 1) {
    throw new BadRequestError(
      "Suggestion is expired, already executing, or already executed.",
    );
  }
  return { ...input, claimedAt };
}

export { executeExternalWebhook } from "@/lib/agents/external-webhook-service";

const REVERTABLE_ITEM_FIELDS = [
  "positionX",
  "positionY",
  "width",
  "height",
  "zIndex",
  "content",
  "tags",
] as const;
type RevertableItemField = (typeof REVERTABLE_ITEM_FIELDS)[number];

/** Structural equality for JSON-shaped values, ignoring object key order. */
function sameJson(left: unknown, right: unknown): boolean {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object" && !(value instanceof Date)) {
      return Object.fromEntries(
        Object.keys(value as Record<string, unknown>)
          .sort()
          .map((key) => [
            key,
            canonical((value as Record<string, unknown>)[key]),
          ]),
      );
    }
    return value;
  };
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

async function applyRevertOperation(
  tx: Prisma.TransactionClient,
  changeRecord: {
    id: string;
    targetType: string;
    targetId: string;
    operation: string;
    before: Prisma.JsonValue | null;
    after: Prisma.JsonValue | null;
    reversible: boolean;
  },
  userId: string,
  rollbackChangeSetId: string,
) {
  if (!changeRecord.reversible) {
    throw new BadRequestError(
      `Change record ${changeRecord.id} is not reversible.`,
    );
  }

  if (
    changeRecord.targetType === "CanvasItem" &&
    changeRecord.operation === ARCHIVE_OPERATION
  ) {
    // IMP-070: an archived item goes back onto its board.
    await revertArchivedItem(tx, {
      targetId: changeRecord.targetId,
      userId,
      rollbackChangeSetId,
      after: changeRecord.after,
    });
    return;
  }

  if (
    changeRecord.targetType === "CanvasItem" &&
    changeRecord.operation === "CREATE"
  ) {
    const existing = await tx.canvasItem.findUnique({
      where: { id: changeRecord.targetId },
    });
    if (existing && existing.deletedAt === null) {
      const deletedAt = new Date();
      await lockCanvasForMutation(tx, existing.canvasId);
      const deleted = await tx.canvasItem.update({
        where: { id: changeRecord.targetId },
        data: {
          deletedAt,
          deletedById: userId,
          updatedById: userId,
          version: {
            increment: 1,
          },
        },
      });
      await recordCanvasItemEvent(tx, {
        canvasId: deleted.canvasId,
        actorId: userId,
        itemId: deleted.id,
        version: deleted.version,
        operation: "deleted",
      });

      await tx.changeRecord.create({
        data: {
          changeSetId: rollbackChangeSetId,
          targetType: "CanvasItem",
          targetId: changeRecord.targetId,
          operation: "ROLLBACK_CREATE",
          before: toJsonValue(existing),
          after: toJsonValue({ ...existing, deletedAt }),
          reversible: true,
        },
      });
    }
    return;
  }

  if (
    changeRecord.targetType === "Comment" &&
    changeRecord.operation === "CREATE"
  ) {
    const existing = await tx.comment.findUnique({
      where: { id: changeRecord.targetId },
    });
    if (existing && existing.deletedAt === null) {
      const deletedAt = new Date();
      await tx.comment.update({
        where: { id: changeRecord.targetId },
        data: {
          deletedAt,
        },
      });

      await tx.changeRecord.create({
        data: {
          changeSetId: rollbackChangeSetId,
          targetType: "Comment",
          targetId: changeRecord.targetId,
          operation: "ROLLBACK_CREATE",
          before: toJsonValue(existing),
          after: toJsonValue({ ...existing, deletedAt }),
          reversible: true,
        },
      });
    }
    return;
  }

  if (
    changeRecord.targetType === "KnowledgeEntity" &&
    changeRecord.operation === "CREATE"
  ) {
    const existing = await tx.knowledgeEntity.findUnique({
      where: { id: changeRecord.targetId },
    });
    if (existing) {
      await tx.knowledgeEntity.delete({ where: { id: changeRecord.targetId } });
      await tx.changeRecord.create({
        data: {
          changeSetId: rollbackChangeSetId,
          targetType: "KnowledgeEntity",
          targetId: changeRecord.targetId,
          operation: "ROLLBACK_CREATE",
          before: toJsonValue(existing),
          after: Prisma.JsonNull,
          reversible: true,
        },
      });
    }
    return;
  }

  if (
    changeRecord.targetType === "ItemEntityLink" &&
    changeRecord.operation === "CREATE"
  ) {
    const existing = await tx.itemEntityLink.findUnique({
      where: { id: changeRecord.targetId },
    });
    if (existing) {
      await tx.itemEntityLink.delete({ where: { id: changeRecord.targetId } });
      await tx.changeRecord.create({
        data: {
          changeSetId: rollbackChangeSetId,
          targetType: "ItemEntityLink",
          targetId: changeRecord.targetId,
          operation: "ROLLBACK_CREATE",
          before: toJsonValue(existing),
          after: Prisma.JsonNull,
          reversible: true,
        },
      });
    }
    return;
  }

  if (
    changeRecord.targetType === "KnowledgeRelation" &&
    changeRecord.operation === "CREATE"
  ) {
    const existing = await tx.knowledgeRelation.findUnique({
      where: { id: changeRecord.targetId },
    });
    if (existing) {
      await tx.knowledgeRelation.delete({
        where: { id: changeRecord.targetId },
      });
      await tx.changeRecord.create({
        data: {
          changeSetId: rollbackChangeSetId,
          targetType: "KnowledgeRelation",
          targetId: changeRecord.targetId,
          operation: "ROLLBACK_CREATE",
          before: toJsonValue(existing),
          after: Prisma.JsonNull,
          reversible: true,
        },
      });
    }
    return;
  }

  if (
    changeRecord.targetType === "Canvas" &&
    changeRecord.operation === "CREATE"
  ) {
    // A board an agent made (boards_create). Undo removes it only while it
    // holds nothing, so the user's later additions are never lost.
    const existing = await tx.canvas.findUnique({
      where: { id: changeRecord.targetId },
      select: { id: true, name: true, userId: true, createdAt: true },
    });
    if (existing) {
      // Deleting the canvas cascades to every row below, so any of them
      // means the board holds the user's content: items in the trash or
      // archive, saved (MANUAL) versions, embeds, shares, open invitations,
      // clip batches, connections and uploads. AUTO versions are retention-
      // thinned snapshots and do not count. revertChangeSet already holds the
      // canvas mutation lock, so nothing can be added between these counts
      // and the delete.
      const canvasId = existing.id;
      const counts = await Promise.all([
        tx.canvasItem.count({ where: { canvasId } }),
        tx.canvasVersion.count({ where: { canvasId, kind: "MANUAL" } }),
        tx.canvasEmbed.count({ where: { canvasId } }),
        tx.canvasShare.count({ where: { canvasId } }),
        tx.canvasShareInvitation.count({
          where: { canvasId, respondedAt: null },
        }),
        tx.clipBatch.count({ where: { canvasId } }),
        tx.itemConnection.count({ where: { canvasId } }),
        tx.uploadAsset.count({
          where: { canvasId, status: { not: "DELETED" } },
        }),
      ]);
      if (counts.some((count) => count > 0)) {
        throw new BadRequestError(
          "This canvas holds content now (items, including ones in the trash, saved versions, embeds or shares). Undo those first, or delete the canvas in Memoria.",
        );
      }
      await purgeCanvas(tx, canvasId);
      await tx.changeRecord.create({
        data: {
          changeSetId: rollbackChangeSetId,
          targetType: "Canvas",
          targetId: changeRecord.targetId,
          operation: "ROLLBACK_CREATE",
          before: toJsonValue(existing),
          after: Prisma.JsonNull,
          reversible: false,
        },
      });
    }

    const grantedAgentProfileId =
      changeRecord.after &&
      typeof changeRecord.after === "object" &&
      !Array.isArray(changeRecord.after) &&
      typeof changeRecord.after.grantedAgentProfileId === "string"
        ? changeRecord.after.grantedAgentProfileId
        : null;
    if (grantedAgentProfileId) {
      const profile = await tx.agentProfile.findFirst({
        where: { id: grantedAgentProfileId, userId },
        select: { allowedCanvasIds: true },
      });
      if (profile?.allowedCanvasIds.includes(changeRecord.targetId)) {
        await tx.agentProfile.update({
          where: { id: grantedAgentProfileId },
          data: {
            allowedCanvasIds: profile.allowedCanvasIds.filter(
              (canvasId) => canvasId !== changeRecord.targetId,
            ),
          },
        });
      }
    }
    return;
  }

  if (
    changeRecord.targetType === "CanvasItem" &&
    changeRecord.operation === "MOVE" &&
    changeRecord.before
  ) {
    // An approved Ask command moved this item to another board (IMP-068).
    // Undo returns it to the board and spot it came from.
    const snapshot = changeRecord.before as unknown as PrismaCanvasItem;
    const existing = await tx.canvasItem.findFirst({
      where: {
        id: changeRecord.targetId,
        canvas: { userId, deletedAt: null },
      },
    });
    if (!existing) {
      throw new NotFoundError(
        `Canvas item ${changeRecord.targetId} no longer exists.`,
      );
    }
    const source = await tx.canvas.findFirst({
      where: { id: snapshot.canvasId, userId, deletedAt: null },
      select: { id: true },
    });
    if (!source) {
      throw new BadRequestError(
        "The canvas this item came from is gone, so it cannot go back.",
      );
    }
    // Only undo a move the user has not overridden: the item must still be
    // live where the change set left it. Records without an `after` snapshot
    // (older rows) fall back to "not trashed and not already back home".
    const leftOn = snapshotCanvasId(changeRecord.after);
    if (
      existing.deletedAt ||
      (leftOn
        ? existing.canvasId !== leftOn
        : existing.canvasId === snapshot.canvasId)
    ) {
      throw new BadRequestError(
        "This item has moved since, so the move cannot be undone.",
      );
    }
    for (const canvasId of [existing.canvasId, snapshot.canvasId].sort()) {
      await lockCanvasForMutation(tx, canvasId);
    }
    // Lines cannot cross boards: lines drawn on the destination board after
    // the move go with the undo, as the forward move dropped the old ones.
    // The item's original lines come back through their DELETE records.
    if (existing.canvasId !== snapshot.canvasId) {
      const destinationLines = await tx.itemConnection.findMany({
        where: {
          canvasId: existing.canvasId,
          OR: [{ fromId: existing.id }, { toId: existing.id }],
        },
      });
      if (destinationLines.length > 0) {
        await tx.itemConnection.deleteMany({
          where: { id: { in: destinationLines.map((line) => line.id) } },
        });
        await tx.changeRecord.createMany({
          data: destinationLines.map((line) => ({
            changeSetId: rollbackChangeSetId,
            targetType: "ItemConnection",
            targetId: line.id,
            operation: "ROLLBACK_DELETE",
            before: toJsonValue(line),
            after: Prisma.JsonNull,
            reversible: false,
          })),
        });
      }
    }
    const reverted = await tx.canvasItem.update({
      where: { id: changeRecord.targetId },
      data: {
        canvasId: snapshot.canvasId,
        positionX: snapshot.positionX,
        positionY: snapshot.positionY,
        version: { increment: 1 },
        updatedById: userId,
      },
    });
    await moveItemUploads(tx, reverted.id, snapshot.canvasId);
    if (existing.canvasId !== snapshot.canvasId) {
      await recordCanvasItemEvent(tx, {
        canvasId: existing.canvasId,
        actorId: userId,
        itemId: reverted.id,
        version: reverted.version,
        operation: "deleted",
      });
    }
    await recordCanvasItemEvent(tx, {
      canvasId: snapshot.canvasId,
      actorId: userId,
      itemId: reverted.id,
      version: reverted.version,
      operation:
        existing.canvasId !== snapshot.canvasId ? "created" : "updated",
    });
    await tx.changeRecord.create({
      data: {
        changeSetId: rollbackChangeSetId,
        targetType: "CanvasItem",
        targetId: changeRecord.targetId,
        operation: "ROLLBACK_MOVE",
        before: toJsonValue(existing),
        after: toJsonValue(reverted),
        reversible: false,
      },
    });
    return;
  }

  if (
    changeRecord.targetType === "ItemConnection" &&
    changeRecord.operation === "DELETE" &&
    changeRecord.before
  ) {
    // A line an approved move dropped from the old board (IMP-072). The move
    // records sort newer, so the items are already back; the line returns
    // only while both ends are on that board and nothing has replaced it.
    const snapshot = changeRecord.before as unknown as {
      id: string;
      canvasId: string;
      fromId: string;
      toId: string;
      label: string | null;
      style: string;
      createdAt: string;
    };
    const board = await tx.canvas.findFirst({
      where: { id: snapshot.canvasId, userId, deletedAt: null },
      select: { id: true },
    });
    if (!board) return;
    await lockCanvasForMutation(tx, snapshot.canvasId);
    const endpointIds = Array.from(new Set([snapshot.fromId, snapshot.toId]));
    const [endpoints, clash] = await Promise.all([
      tx.canvasItem.count({
        where: { id: { in: endpointIds }, canvasId: snapshot.canvasId },
      }),
      tx.itemConnection.findFirst({
        where: {
          OR: [
            { id: snapshot.id },
            {
              canvasId: snapshot.canvasId,
              fromId: snapshot.fromId,
              toId: snapshot.toId,
            },
          ],
        },
        select: { id: true },
      }),
    ]);
    if (endpoints !== endpointIds.length || clash) return;
    const restored = await tx.itemConnection.create({
      data: {
        id: snapshot.id,
        canvasId: snapshot.canvasId,
        fromId: snapshot.fromId,
        toId: snapshot.toId,
        label: snapshot.label,
        style: snapshot.style,
        createdAt: new Date(snapshot.createdAt),
      },
    });
    // Arrows are the one record of a link (IMP-095): a line with no arrow on
    // the board gets one, and the row keeps its id, label and style.
    if ((await arrowsForLink(tx, snapshot)).length === 0) {
      try {
        await createLinkArrow(tx, {
          canvasId: snapshot.canvasId,
          actorId: userId,
          fromId: snapshot.fromId,
          toId: snapshot.toId,
          label: snapshot.label,
          style: snapshot.style,
        });
      } catch (error) {
        if (!(error instanceof LinkEndpointError)) throw error;
        // An end is trashed or is an arrow: the line cannot be drawn.
        await tx.itemConnection.delete({ where: { id: restored.id } });
        return;
      }
    }
    await tx.changeRecord.create({
      data: {
        changeSetId: rollbackChangeSetId,
        targetType: "ItemConnection",
        targetId: restored.id,
        operation: "ROLLBACK_DELETE",
        before: Prisma.JsonNull,
        after: toJsonValue(restored),
        reversible: false,
      },
    });
    return;
  }

  if (
    changeRecord.operation === "UPDATE" &&
    changeRecord.before &&
    changeRecord.targetType === "CanvasItem"
  ) {
    const snapshot = changeRecord.before as unknown as PrismaCanvasItem;
    const existing = await tx.canvasItem.findUnique({
      where: { id: changeRecord.targetId },
    });
    if (!existing) {
      throw new NotFoundError(
        `Canvas item ${changeRecord.targetId} no longer exists.`,
      );
    }

    await lockCanvasForMutation(tx, existing.canvasId);
    // Restore a field only while it still holds the value the change set
    // left, so later edits (a note's text after a pile sort moved it) are
    // kept. Records without an `after` snapshot (older rows) restore every
    // field as before. A trashed item is left alone either way.
    const leftBy = changeRecord.after as unknown as Partial<
      Record<RevertableItemField, unknown>
    > | null;
    const data: Prisma.CanvasItemUncheckedUpdateInput = {};
    if (!existing.deletedAt) {
      for (const field of REVERTABLE_ITEM_FIELDS) {
        if (
          leftBy &&
          (!(field in leftBy) || !sameJson(existing[field], leftBy[field]))
        ) {
          continue;
        }
        if (sameJson(existing[field], snapshot[field])) continue;
        Object.assign(data, {
          [field]:
            field === "content"
              ? toJsonValue(snapshot.content)
              : snapshot[field],
        });
      }
    }

    if (Object.keys(data).length === 0) {
      await tx.changeRecord.create({
        data: {
          changeSetId: rollbackChangeSetId,
          targetType: "CanvasItem",
          targetId: changeRecord.targetId,
          operation: "ROLLBACK_UPDATE",
          before: toJsonValue(existing),
          after: toJsonValue(existing),
          reversible: false,
        },
      });
      return;
    }

    const reverted = await tx.canvasItem.update({
      where: { id: changeRecord.targetId },
      data: {
        ...data,
        version: {
          increment: 1,
        },
        updatedById: userId,
      },
    });
    await recordCanvasItemEvent(tx, {
      canvasId: reverted.canvasId,
      actorId: userId,
      itemId: reverted.id,
      version: reverted.version,
      operation: "updated",
    });

    await tx.changeRecord.create({
      data: {
        changeSetId: rollbackChangeSetId,
        targetType: "CanvasItem",
        targetId: changeRecord.targetId,
        operation: "ROLLBACK_UPDATE",
        before: toJsonValue(existing),
        after: toJsonValue(reverted),
        // There is no inverse for a rollback; undo it by editing again.
        reversible: false,
      },
    });
    return;
  }

  throw new BadRequestError(
    `Unsupported revert operation for ${changeRecord.targetType}:${changeRecord.operation}.`,
  );
}

/**
 * Authorizes an agent or integration token to revert a change set. A token may
 * only undo change sets made under its own agent profile, and only on canvases
 * its allowlist still covers. A canvas-scoped change set is checked by its
 * scope; any other scope is checked through the current canvas of every
 * record it touches, and a record whose canvas cannot be resolved is denied.
 * User-session undo does not go through this check.
 */
export async function assertAgentMayRevertChangeSet(input: {
  userId: string;
  agentProfile: Parameters<typeof assertCanvasScope>[0] & { id: string };
  changeSetId: string;
}) {
  const changeSet = await prisma.changeSet.findFirst({
    where: { id: input.changeSetId, userId: input.userId },
    select: {
      id: true,
      agentProfileId: true,
      scopeType: true,
      scopeId: true,
      changeRecords: { select: { targetType: true, targetId: true } },
    },
  });

  if (!changeSet) {
    throw new NotFoundError("Change set not found.");
  }

  if (changeSet.agentProfileId !== input.agentProfile.id) {
    throw new ForbiddenError(
      "The selected agent profile did not make this change set.",
    );
  }

  if (changeSet.scopeType === "canvas") {
    assertCanvasScope(input.agentProfile, changeSet.scopeId);
    return;
  }

  const itemIds = [
    ...new Set(
      changeSet.changeRecords
        .filter((record) => record.targetType === "CanvasItem")
        .map((record) => record.targetId),
    ),
  ];
  const items = itemIds.length
    ? await prisma.canvasItem.findMany({
        where: { id: { in: itemIds } },
        select: { id: true, canvasId: true },
      })
    : [];
  const canvasByItem = new Map(items.map((item) => [item.id, item.canvasId]));

  for (const record of changeSet.changeRecords) {
    const canvasId =
      record.targetType === "CanvasItem"
        ? canvasByItem.get(record.targetId)
        : record.targetType === "Canvas"
          ? record.targetId
          : undefined;
    if (!canvasId) {
      throw new ForbiddenError(
        "The selected agent profile is not allowed to revert this change set.",
      );
    }
    assertCanvasScope(input.agentProfile, canvasId);
  }
}

/**
 * Rejects a revert that would change state on a canvas outside the agent
 * profile's allowedCanvasIds. A canvas-scoped change set touches its scope
 * canvas; a user-scoped one (archive, Ask move) touches every canvas its
 * records name: Canvas targets, the canvases in each before/after snapshot
 * and the board each recorded item is on now. A record naming no canvas
 * cannot be scoped and is refused. Authorship is not checked here.
 */
export async function assertChangeSetWithinCanvasScope(input: {
  userId: string;
  agentProfile: Parameters<typeof assertCanvasScope>[0];
  changeSetId: string;
}) {
  const changeSet = await prisma.changeSet.findFirst({
    where: { id: input.changeSetId, userId: input.userId },
    select: {
      scopeType: true,
      scopeId: true,
      changeRecords: {
        select: { targetType: true, targetId: true, before: true, after: true },
      },
    },
  });
  if (!changeSet) {
    throw new NotFoundError("Change set not found.");
  }
  if (changeSet.scopeType === "canvas") {
    assertCanvasScope(input.agentProfile, changeSet.scopeId);
  }

  const itemIds = [
    ...new Set(
      changeSet.changeRecords
        .filter((record) => record.targetType === "CanvasItem")
        .map((record) => record.targetId),
    ),
  ];
  const items = itemIds.length
    ? await prisma.canvasItem.findMany({
        where: { id: { in: itemIds } },
        select: { id: true, canvasId: true },
      })
    : [];
  const canvasByItem = new Map(items.map((item) => [item.id, item.canvasId]));

  for (const record of changeSet.changeRecords) {
    const canvasIds = new Set<string>();
    if (record.targetType === "Canvas") canvasIds.add(record.targetId);
    const current =
      record.targetType === "CanvasItem"
        ? canvasByItem.get(record.targetId)
        : undefined;
    for (const canvasId of [
      current,
      snapshotCanvasId(record.before),
      snapshotCanvasId(record.after),
    ]) {
      if (canvasId) canvasIds.add(canvasId);
    }
    if (canvasIds.size === 0 && changeSet.scopeType !== "canvas") {
      throw new ForbiddenError(
        "The selected agent profile is not allowed to revert this change set.",
      );
    }
    for (const canvasId of canvasIds) {
      assertCanvasScope(input.agentProfile, canvasId);
    }
  }
}

function snapshotCanvasId(value: Prisma.JsonValue | null) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const canvasId = (value as Record<string, unknown>).canvasId;
  return typeof canvasId === "string" ? canvasId : null;
}

/**
 * Locks every canvas a revert can touch, in ascending id order, before the
 * first record is applied: archive and Ask move change sets are user-scoped
 * and span boards, and locking them lazily in record order can deadlock
 * against archiveItems, which locks in sorted order. The per-record locks in
 * applyRevertOperation then re-lock canvases already held.
 */
async function lockRevertCanvases(
  tx: Prisma.TransactionClient,
  input: {
    scopeType: string;
    scopeId: string;
    changeRecords: Array<{
      targetType: string;
      targetId: string;
      operation: string;
      before: Prisma.JsonValue | null;
      after: Prisma.JsonValue | null;
    }>;
  },
) {
  const canvasIds = new Set<string>();
  if (input.scopeType === "canvas") canvasIds.add(input.scopeId);
  const itemIds = new Set<string>();
  for (const record of input.changeRecords) {
    if (record.targetType === "CanvasItem") {
      itemIds.add(record.targetId);
      for (const snapshot of [record.before, record.after]) {
        const canvasId = snapshotCanvasId(snapshot);
        if (canvasId) canvasIds.add(canvasId);
      }
    } else if (record.targetType === "ItemConnection") {
      const canvasId =
        snapshotCanvasId(record.before) ?? snapshotCanvasId(record.after);
      if (canvasId) canvasIds.add(canvasId);
    } else if (
      record.targetType === "Canvas" &&
      record.operation === "CREATE"
    ) {
      canvasIds.add(record.targetId);
    }
  }

  const currentCanvasIds = async () =>
    itemIds.size === 0
      ? []
      : (
          await tx.canvasItem.findMany({
            where: { id: { in: Array.from(itemIds) } },
            select: { canvasId: true },
          })
        ).map((item) => item.canvasId);

  for (const canvasId of await currentCanvasIds()) canvasIds.add(canvasId);
  const locked = Array.from(canvasIds).sort();
  for (const canvasId of locked) {
    await lockCanvasForMutation(tx, canvasId);
  }

  // An item moved to another board between the read and the locks: taking
  // that lock now would break the order, so ask for a retry instead.
  const lockedSet = new Set(locked);
  if ((await currentCanvasIds()).some((canvasId) => !lockedSet.has(canvasId))) {
    throw new ConflictError(
      "Items in this change moved while it was being undone. Try again.",
    );
  }
}

export async function revertChangeSet(input: {
  actor: ActorContext;
  changeSetId: string;
}) {
  const originalChangeSet = await prisma.changeSet.findFirst({
    where: {
      id: input.changeSetId,
      userId: input.actor.userId,
    },
    select: { id: true, scopeType: true, scopeId: true, revertedAt: true },
  });

  if (!originalChangeSet) {
    throw new NotFoundError("Change set not found.");
  }

  if (originalChangeSet.revertedAt) {
    throw new ForbiddenError("This change set has already been reverted.");
  }

  return prisma.$transaction(async (tx) => {
    const revertedAt = new Date();
    // Claim the change set first: a concurrent revert blocks on this row and
    // then matches nothing, so the inverse is applied at most once. A failed
    // revert rolls the claim back with the transaction.
    const claim = await tx.changeSet.updateMany({
      where: {
        id: originalChangeSet.id,
        userId: input.actor.userId,
        revertedAt: null,
      },
      data: { status: ChangeSetStatus.REVERTED, revertedAt },
    });
    if (claim.count !== 1) {
      throw new ForbiddenError("This change set has already been reverted.");
    }
    const changeRecords = await tx.changeRecord.findMany({
      where: { changeSetId: originalChangeSet.id },
      orderBy: { createdAt: "desc" },
    });
    await lockRevertCanvases(tx, {
      scopeType: originalChangeSet.scopeType,
      scopeId: originalChangeSet.scopeId,
      changeRecords,
    });

    const rollbackAction = await tx.agentAction.create({
      data: {
        userId: input.actor.userId,
        agentProfileId: input.actor.agentProfileId,
        integrationAccountId: input.actor.integrationAccountId ?? null,
        modelCredentialId: input.actor.modelCredentialId ?? null,
        kind: AgentActionKind.ROLLBACK,
        rung: AGENT_CAPABILITY_RUNGS.WRITE_SINGLE,
        status: AgentActionStatus.RUNNING,
        summary: `Rollback change set ${originalChangeSet.id}`,
        requestFingerprint: buildRequestFingerprint({
          changeSetId: originalChangeSet.id,
          rollback: true,
        }),
      },
    });

    const rollbackChangeSet = await tx.changeSet.create({
      data: {
        userId: input.actor.userId,
        agentProfileId: input.actor.agentProfileId,
        agentActionId: rollbackAction.id,
        scopeType: originalChangeSet.scopeType,
        scopeId: originalChangeSet.scopeId,
        status: ChangeSetStatus.RUNNING,
        summary: `Rollback change set ${originalChangeSet.id}`,
      },
    });

    for (const changeRecord of changeRecords) {
      await applyRevertOperation(
        tx,
        changeRecord,
        input.actor.userId,
        rollbackChangeSet.id,
      );
    }

    await tx.changeRecord.updateMany({
      where: {
        changeSetId: originalChangeSet.id,
        revertedAt: null,
      },
      data: {
        revertedAt,
      },
    });

    // Already set by the claim; kept so the row's final write is explicit.
    await tx.changeSet.update({
      where: { id: originalChangeSet.id },
      data: {
        status: ChangeSetStatus.REVERTED,
        revertedAt,
      },
    });

    await tx.changeSet.update({
      where: { id: rollbackChangeSet.id },
      data: {
        status: ChangeSetStatus.COMPLETED,
        completedAt: revertedAt,
      },
    });

    await tx.agentAction.update({
      where: { id: rollbackAction.id },
      data: {
        status: AgentActionStatus.COMPLETED,
      },
    });

    return {
      rollbackActionId: rollbackAction.id,
      rollbackChangeSetId: rollbackChangeSet.id,
      revertedChangeSetId: originalChangeSet.id,
    };
  });
}
