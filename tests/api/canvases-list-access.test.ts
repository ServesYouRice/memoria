/**
 * IMP-169: the canvas list says who can see each canvas as counts only:
 * people with access, and invitations that are still open.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  count: vi.fn(),
  findMany: vi.fn(),
}));

vi.mock("@/lib/api/auth", () => ({ requireAuth: mocks.requireAuth }));
vi.mock("@/lib/db", () => ({
  prisma: {
    canvas: { count: mocks.count, findMany: mocks.findMany },
    workspace: { findFirst: vi.fn() },
  },
}));

import { GET } from "@/app/api/v1/canvases/route";

function row(id: string, isPublic: boolean, shares: number, invited: number) {
  return {
    id,
    name: id,
    userId: "cuser000001",
    workspaceId: null,
    zoomLevel: 1,
    panX: 0,
    panY: 0,
    thumbnailKey: null,
    thumbnailRevision: BigInt(0),
    isPublic,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-02T00:00:00Z"),
    _count: { shares, shareInvitations: invited },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAuth.mockResolvedValue({ userId: "cuser000001" });
  mocks.count.mockResolvedValue(4);
  mocks.findMany.mockResolvedValue([
    row("cprivate0001", false, 0, 0),
    row("cinvited0001", false, 0, 2),
    row("caccepted001", false, 1, 0),
    row("cpublic00001", true, 0, 0),
  ]);
});

describe("GET /api/v1/canvases access summary (IMP-169)", () => {
  it("returns people and open invitations as counts", async () => {
    const response = await GET(
      new Request("https://memoria.example/api/v1/canvases") as never,
      {} as never,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      canvases: Array<{
        id: string;
        isPublic: boolean;
        access: { people: number; invited: number };
      }>;
    };
    expect(
      body.canvases.map(({ id, isPublic, access }) => ({
        id,
        isPublic,
        access,
      })),
    ).toEqual([
      {
        id: "cprivate0001",
        isPublic: false,
        access: { people: 0, invited: 0 },
      },
      {
        id: "cinvited0001",
        isPublic: false,
        access: { people: 0, invited: 2 },
      },
      {
        id: "caccepted001",
        isPublic: false,
        access: { people: 1, invited: 0 },
      },
      { id: "cpublic00001", isPublic: true, access: { people: 0, invited: 0 } },
    ]);
    // No collaborator details leave the server.
    expect(JSON.stringify(body)).not.toMatch(/email|_count|shares/);
  });

  it("counts only invitations that are unanswered and unexpired", async () => {
    await GET(
      new Request("https://memoria.example/api/v1/canvases") as never,
      {} as never,
    );
    const { select } = mocks.findMany.mock.calls[0]![0] as {
      select: {
        _count: {
          select: {
            shares: boolean;
            shareInvitations: {
              where: { respondedAt: null; expiresAt: { gt: Date } };
            };
          };
        };
      };
    };
    expect(select._count.select.shares).toBe(true);
    const where = select._count.select.shareInvitations.where;
    expect(where.respondedAt).toBeNull();
    expect(where.expiresAt.gt).toBeInstanceOf(Date);
  });
});
