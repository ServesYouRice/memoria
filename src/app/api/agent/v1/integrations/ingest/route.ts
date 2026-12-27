import { type NextRequest, NextResponse } from "next/server";
import { AgentActionKind } from "@/generated/prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { withApiHandler } from "@/lib/api/route-handler";
import { resolveAgentRequestContext } from "@/lib/agents/auth";
import { assertAgentCapability, assertCanvasScope } from "@/lib/agents/policy";
import { AGENT_CAPABILITY_RUNGS } from "@/lib/agents/constants";
import { createCanvasItemWrite } from "@/lib/agents/service-core";
import { ItemType } from "@/types/canvas";
import { parseCanvasItemContent } from "@/lib/validation/canvas-item";
import { ForbiddenError, NotFoundError } from "@/lib/errors";
import {
  assertLockedInboxPrivate,
  findInbox,
  privateInboxForCapture,
} from "@/lib/services/inbox-destination";

const integrationIngestSchema = z.object({
  type: z.enum(["note", "bookmark"]),
  content: z.string().min(1),
  title: z.string().max(255).optional(),
  description: z.string().max(2000).optional(),
  canvasId: z.string().cuid().optional(),
});

export const POST = withApiHandler(async (request: NextRequest) => {
  const context = await resolveAgentRequestContext(request, {
    allowUserSession: false,
    requireAgentProfile: true,
  });

  if (!context.agentProfile) {
    throw new ForbiddenError("Agent profile context is required.");
  }

  assertAgentCapability(context.agentProfile, AGENT_CAPABILITY_RUNGS.INGEST);

  const body = await request.json();
  const data = integrationIngestSchema.parse(body);

  // Integrations save only to the person's recorded Inbox (IMP-162). Without
  // an explicit canvas it must be private; naming it is a deliberate choice.
  const inbox = data.canvasId
    ? await findInbox(prisma, context.userId)
    : await privateInboxForCapture(prisma, context.userId);
  const targetCanvas =
    inbox &&
    (context.agentProfile.allowedCanvasIds.length === 0 ||
      context.agentProfile.allowedCanvasIds.includes(inbox.id))
      ? inbox
      : null;

  if (!targetCanvas) {
    throw new NotFoundError("Inbox canvas not found for this integration.");
  }

  if (data.canvasId && data.canvasId !== targetCanvas.id) {
    throw new ForbiddenError(
      "Integration ingest is limited to the Inbox canvas.",
    );
  }

  assertCanvasScope(context.agentProfile, targetCanvas.id);

  const itemType = data.type === "note" ? ItemType.NOTE : ItemType.BOOKMARK;
  const content =
    data.type === "note"
      ? { text: data.content }
      : {
          url: data.content,
          title: data.title || data.content,
          description: data.description,
        };

  const validatedContent = parseCanvasItemContent(itemType, content);

  const result = await createCanvasItemWrite({
    actor: {
      userId: context.userId,
      agentProfileId: context.agentProfile.id,
      integrationAccountId: context.integrationAccountId,
      modelCredentialId: context.agentProfile.defaultModelCredentialId,
    },
    canvasId: targetCanvas.id,
    itemData: {
      type: itemType,
      positionX: 80,
      positionY: 80,
      width: data.type === "note" ? 320 : 360,
      height: data.type === "note" ? 220 : 120,
      zIndex: 0,
      content: validatedContent,
      tags: [],
    },
    summary: `Ingest ${data.type} into Inbox`,
    rung: AGENT_CAPABILITY_RUNGS.INGEST,
    actionKind: AgentActionKind.INGEST,
    ...(data.canvasId
      ? {}
      : {
          assertLocked: (tx) => assertLockedInboxPrivate(tx, targetCanvas.id),
        }),
  });

  return NextResponse.json(result, { status: 201 });
});
