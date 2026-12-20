/**
 * IMP-164 — the consent screen offers read-only access separately from
 * adding, commenting and editing, and the server records only what was
 * approved on the connected app's agent profile, which every request (and
 * every refreshed token) is checked against.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  canvasFindMany: vi.fn(),
  profileCreate: vi.fn(),
  codeCreate: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const tx = {
    agentProfile: { create: mocks.profileCreate },
    oAuthAuthorizationCode: { create: mocks.codeCreate },
  };
  return {
    prisma: {
      canvas: { findMany: mocks.canvasFindMany },
      $transaction: async (callback: (client: unknown) => unknown) =>
        callback(tx),
    },
  };
});

import { createConsentTicket, decideConsent } from "@/lib/oauth/service";
import { AGENT_CAPABILITY_RUNGS as R } from "@/lib/agents/constants";

const request = {
  clientId: "client-1",
  clientName: "Helper",
  redirectUri: "https://app.example/cb",
  codeChallenge: "x".repeat(43),
  state: null,
  resource: "http://localhost:3000/api/agent/v1/mcp",
};

async function approve(extra: Record<string, unknown>) {
  await decideConsent({
    ticket: createConsentTicket(request, "u1"),
    userId: "u1",
    approve: true,
    canvasIds: ["c1"],
    allowDirectWrites: false,
    ...extra,
  } as Parameters<typeof decideConsent>[0]);
  return mocks.profileCreate.mock.calls.at(-1)![0].data;
}

describe("connected-app access levels (IMP-164)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canvasFindMany.mockResolvedValue([{ id: "c1" }]);
    mocks.profileCreate.mockResolvedValue({ id: "profile-1" });
  });

  it("grants reading only when read-only is chosen", async () => {
    const data = await approve({ access: "read" });
    expect(data.enabledRungs).toEqual([R.READ]);
    expect(data.maxCapabilityRung).toBe(R.READ);
    expect(data.allowedCanvasIds).toEqual(["c1"]);
  });

  it("adds saving, commenting and suggestions only when chosen", async () => {
    const data = await approve({ access: "contribute" });
    expect(data.enabledRungs).toEqual([R.READ, R.INGEST, R.COMMENT, R.PROPOSE]);
  });

  it("adds direct edits only when chosen", async () => {
    const data = await approve({ access: "edit" });
    expect(data.enabledRungs).toEqual(
      expect.arrayContaining([R.WRITE_SINGLE, R.WRITE_GROUP]),
    );
  });

  it("never lets a read-only answer carry direct writes", async () => {
    const data = await approve({ access: "read", allowDirectWrites: true });
    expect(data.enabledRungs).toEqual([R.READ]);
  });
});
