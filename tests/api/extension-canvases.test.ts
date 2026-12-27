/**
 * IMP-093: the browser button lists the canvases it can save to. The route
 * needs an API key, is rate-limited, and returns names, ids and two marks only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type * as InboxDestination from "@/lib/services/inbox-destination";

const mocks = vi.hoisted(() => ({
  authenticateApiKey: vi.fn(),
  checkApiKeyRateLimit: vi.fn(),
  findMany: vi.fn(),
}));

vi.mock("@/lib/api/api-key-auth", () => ({
  authenticateApiKey: mocks.authenticateApiKey,
  checkApiKeyRateLimit: mocks.checkApiKeyRateLimit,
  getApiKeyRateLimitHeaders: () => ({ "X-RateLimit-Limit": "60" }),
}));
// The recorded Inbox (IMP-162); the resolver has its own tests.
vi.mock("@/lib/services/inbox-destination", async (importOriginal) => ({
  ...(await importOriginal<typeof InboxDestination>()),
  findInbox: async () => ({ id: "c1", name: "Inbox", audience: "private" }),
}));
vi.mock("@/lib/db", () => ({
  prisma: { canvas: { findMany: mocks.findMany } },
}));

import { GET } from "@/app/api/v1/extensions/canvases/route";

function request() {
  return new NextRequest("http://localhost/api/v1/extensions/canvases", {
    headers: { "x-api-key": "mk_test_key_value_123456789" },
  });
}

const seenBy = (shares: number) => ({
  isPublic: false,
  shareToken: null,
  _count: { shares, embeds: 0, shareInvitations: 0 },
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.authenticateApiKey.mockResolvedValue({
    apiKeyId: "key-1",
    user: { id: "user-1" },
  });
  mocks.checkApiKeyRateLimit.mockResolvedValue({
    allowed: true,
    limit: 60,
    remaining: 59,
    resetAt: 0,
    resetIn: 60,
  });
});

describe("GET /api/v1/extensions/canvases", () => {
  it("lists the owner's canvases, Inbox first, and marks the Inbox and shared ones", async () => {
    mocks.findMany.mockResolvedValue([
      { id: "c2", name: "Trips", secret: "no", ...seenBy(1) },
      { id: "c1", name: "Inbox", ...seenBy(0) },
    ]);
    const response = await GET(request(), { params: Promise.resolve({}) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      canvases: [
        { id: "c1", name: "Inbox", inbox: true, shared: false },
        { id: "c2", name: "Trips", inbox: false, shared: true },
      ],
    });
    expect(mocks.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "user-1", deletedAt: null },
        select: expect.objectContaining({ id: true, name: true }),
      }),
    );
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it("refuses a missing or wrong key", async () => {
    mocks.authenticateApiKey.mockResolvedValue(null);
    const response = await GET(request(), { params: Promise.resolve({}) });
    expect(response.status).toBe(401);
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it("is rate-limited per key", async () => {
    mocks.checkApiKeyRateLimit.mockResolvedValue({
      allowed: false,
      limit: 60,
      remaining: 0,
      resetAt: 0,
      resetIn: 30,
    });
    const response = await GET(request(), { params: Promise.resolve({}) });
    expect(response.status).toBe(429);
    expect(mocks.findMany).not.toHaveBeenCalled();
  });
});
