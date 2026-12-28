/**
 * Approved suggestions run through the REST action and the MCP tool. The
 * process may die right after the write: `markSuggestionExecuted` never runs
 * here, so EXECUTED can only come from the write's own transaction.
 */
import { randomBytes } from "crypto";
import { NextRequest } from "next/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRequestContext } from "@/lib/agents/auth";
import type * as ServiceCore from "@/lib/agents/service-core";

const state = vi.hoisted(() => ({
  context: null as AgentRequestContext | null,
  deliver: vi.fn(),
}));

vi.mock("@/lib/agents/auth", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveAgentRequestContext: async () => state.context,
}));
vi.mock("@/lib/agents/service-core", async (importOriginal) => ({
  ...(await importOriginal<typeof ServiceCore>()),
  markSuggestionExecuted: async () => {
    throw new Error("the process died");
  },
}));
// Webhooks are off in this version; what they would do is tested all the same.
vi.mock("@/lib/agents/external-delivery-policy", () => ({
  requireExternalWebhookExecution: () => undefined,
}));
vi.mock("@/lib/agents/webhooks", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  deliverSignedWebhook: state.deliver,
}));
vi.mock("@/lib/agents/crypto", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  decryptSecret: () => "signing-secret",
}));
vi.mock("@/lib/cache/canvas-cache", () => ({
  invalidateCanvasCache: vi.fn(async () => undefined),
}));
vi.mock("@/lib/cache/redis-client", () => ({ getRedisClient: () => null }));

import { POST as actionsPost } from "@/app/api/agent/v1/actions/route";
import { executeMcpTool } from "@/lib/agents/mcp";
import {
  approveSuggestion,
  claimSuggestionForExecution,
} from "@/lib/agents/service-core";
import { SUGGESTION_CLAIM_STALE_MS } from "@/lib/agents/suggestion-claim";
import { ASK_COMMAND_SUGGESTION_KIND } from "@/lib/ai/ask-commands";
import { prisma } from "@/lib/db";

afterAll(async () => {
  await prisma.$disconnect();
});
beforeEach(() => {
  state.deliver.mockReset();
});

async function setup(
  kind: "INTERNAL_ORGANIZATION" | "EXTERNAL_ACTION",
  payloadFor: (ids: {
    canvasId: string;
    otherCanvasId: string;
    itemId: string;
    accountId: string;
  }) => object,
) {
  const user = await prisma.user.create({
    data: { email: `entry-${randomBytes(6).toString("hex")}@example.com` },
  });
  const canvas = await prisma.canvas.create({
    data: { name: "Board", userId: user.id },
  });
  const other = await prisma.canvas.create({
    data: { name: "Other", userId: user.id },
  });
  const item = await prisma.canvasItem.create({
    data: {
      canvasId: canvas.id,
      type: "NOTE",
      positionX: 0,
      positionY: 0,
      width: 200,
      height: 200,
      content: { text: "First" },
      createdById: user.id,
    },
  });
  const agentProfile = await prisma.agentProfile.create({
    data: {
      userId: user.id,
      name: "Agent",
      allowedCanvasIds: [canvas.id, other.id],
      maxCapabilityRung: 8,
      enabledRungs: [0, 1, 2, 3, 4, 5, 6, 7, 8],
    },
  });
  const account = await prisma.integrationAccount.create({
    data: {
      agentProfileId: agentProfile.id,
      providerType: "WEBHOOK",
      externalAccountId: "https://hooks.example.com/in",
      authMode: "HMAC",
      encryptedSecretOrHash: "x",
      replayCursor: { outboundSigningSecret: "x" },
    },
  });
  const suggestion = await prisma.suggestion.create({
    data: {
      userId: user.id,
      agentProfileId: agentProfile.id,
      kind,
      status: "APPROVED",
      summary: "Do it",
      payload: payloadFor({
        canvasId: canvas.id,
        otherCanvasId: other.id,
        itemId: item.id,
        accountId: account.id,
      }),
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  state.context = {
    actorType: "user",
    userId: user.id,
    agentProfile,
    integrationAccountId: null,
  } as AgentRequestContext;
  return {
    canvas,
    other,
    item,
    ids: { userId: user.id, suggestionId: suggestion.id },
  };
}

const viaRest = async (suggestionId: string) => {
  const response = await actionsPost(
    new NextRequest("http://localhost/api/agent/v1/actions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "execute-suggestion", suggestionId }),
    }),
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
};
const viaMcp = (suggestionId: string) =>
  executeMcpTool(state.context!, "actions.execute_suggestion", {
    suggestionId,
  });
const entryPoints = [
  ["the REST action", viaRest],
  ["the MCP tool", viaMcp],
] as const;

const statusOf = async (id: string) =>
  (await prisma.suggestion.findUniqueOrThrow({ where: { id } })).status;

const createNote = ({ canvasId }: { canvasId: string }) => ({
  kind: "canvas-item-create",
  canvasId,
  item: {
    type: "NOTE",
    positionX: 0,
    positionY: 0,
    width: 200,
    height: 200,
    zIndex: 0,
    content: { text: "hi" },
  },
});

describe("a process that dies right after the write (PostgreSQL)", () => {
  it.each(entryPoints)(
    "leaves a finished suggestion behind, run through %s",
    async (_name, run) => {
      const { ids, canvas } = await setup("INTERNAL_ORGANIZATION", createNote);
      await expect(run(ids.suggestionId)).rejects.toThrow();

      expect(await statusOf(ids.suggestionId)).toBe("EXECUTED");
      await expect(approveSuggestion(ids)).rejects.toThrow();
      await expect(run(ids.suggestionId)).rejects.toThrow();
      expect(
        await prisma.canvasItem.count({ where: { canvasId: canvas.id } }),
      ).toBe(2);
    },
  );

  it("does so for a move proposed in Ask", async () => {
    const { ids, item, other } = await setup(
      "INTERNAL_ORGANIZATION",
      ({ itemId, otherCanvasId }) => ({
        kind: ASK_COMMAND_SUGGESTION_KIND,
        command: {
          type: "move_items",
          itemIds: [itemId],
          boardId: otherCanvasId,
        },
      }),
    );
    await expect(viaRest(ids.suggestionId)).rejects.toThrow();

    const moved = await prisma.canvasItem.findUniqueOrThrow({
      where: { id: item.id },
    });
    expect(moved.canvasId).toBe(other.id);
    expect(await statusOf(ids.suggestionId)).toBe("EXECUTED");
  });
});

const sendWebhook = ({ accountId }: { accountId: string }) => ({
  kind: "external-webhook",
  integrationAccountId: accountId,
  request: { method: "POST", headers: {}, body: { hello: "world" } },
});

const ageClaim = (id: string) =>
  prisma.suggestion.update({
    where: { id },
    data: { actedAt: new Date(Date.now() - SUGGESTION_CLAIM_STALE_MS - 1_000) },
  });

/** A second run takes the suggestion while the first one stalls. */
async function takeOver(ids: { userId: string; suggestionId: string }) {
  await ageClaim(ids.suggestionId);
  await approveSuggestion(ids);
  await claimSuggestionForExecution(ids);
}

/** Runs `meanwhile` just before a webhook run would send. */
function stallAt(meanwhile: () => Promise<unknown>) {
  const create = prisma.agentAction.create.bind(prisma.agentAction);
  return vi.spyOn(prisma.agentAction, "create").mockImplementationOnce((async (
    args: never,
  ) => {
    await meanwhile();
    return create(args);
  }) as never);
}

describe("a run that stalled and fails late (PostgreSQL)", () => {
  it.each(entryPoints)(
    "leaves the claim of the run that took over, through %s",
    async (_name, run) => {
      const { ids } = await setup("INTERNAL_ORGANIZATION", createNote);
      const stalled = vi
        .spyOn(prisma, "$transaction")
        .mockImplementationOnce((async () => {
          await takeOver(ids);
          throw new Error("the database went away");
        }) as never);
      try {
        await expect(run(ids.suggestionId)).rejects.toThrow();
        expect(stalled).toHaveBeenCalled();
      } finally {
        stalled.mockRestore();
      }
      expect(await statusOf(ids.suggestionId)).toBe("EXECUTING");
    },
  );
});

describe("a webhook that is tried again (PostgreSQL)", () => {
  it.each(entryPoints)(
    "carries the idempotency key of the first try, through %s",
    async (_name, run) => {
      const { ids } = await setup("EXTERNAL_ACTION", sendWebhook);
      state.deliver.mockRejectedValue(new Error("timeout"));
      await expect(run(ids.suggestionId)).rejects.toThrow();
      await ageClaim(ids.suggestionId);
      await approveSuggestion(ids);
      await expect(run(ids.suggestionId)).rejects.toThrow();

      const [first, second] = state.deliver.mock.calls.map(([call]) => call);
      expect(second.idempotencyKey).toBe(first.idempotencyKey);
      expect(second.deliveryId).not.toBe(first.deliveryId);
    },
  );

  it.each(entryPoints)(
    "is not sent by a run that stalled and lost its claim, through %s",
    async (_name, run) => {
      const { ids } = await setup("EXTERNAL_ACTION", sendWebhook);
      // The run stalls between its claim and the request; meanwhile the owner
      // approves the suggestion again.
      const stalled = stallAt(async () => {
        await ageClaim(ids.suggestionId);
        await approveSuggestion(ids);
      });
      try {
        await expect(run(ids.suggestionId)).rejects.toThrow();
      } finally {
        stalled.mockRestore();
      }

      expect(state.deliver).not.toHaveBeenCalled();
      expect(await statusOf(ids.suggestionId)).toBe("APPROVED");
    },
  );

  it.each(entryPoints)(
    "is not sent while a second run holds the claim, through %s",
    async (_name, run) => {
      const { ids } = await setup("EXTERNAL_ACTION", sendWebhook);
      const stalled = stallAt(() => takeOver(ids));
      try {
        await expect(run(ids.suggestionId)).rejects.toThrow();
      } finally {
        stalled.mockRestore();
      }

      expect(state.deliver).not.toHaveBeenCalled();
      expect(await statusOf(ids.suggestionId)).toBe("EXECUTING");
    },
  );
});
