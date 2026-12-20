// @vitest-environment happy-dom
/**
 * IMP-169: the dashboard card says who can see a canvas, from the list
 * response itself: private, invited, shared and public-link states.
 */

import React from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canvasListResponseSchema } from "@/lib/api/response-schemas";

const raw = vi.hoisted(() => ({
  canvases: [] as Array<Record<string, unknown>>,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/features/dashboard/components/SomethingOldCard", () => ({
  SomethingOldCard: () => null,
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/lib/hooks/use-templates", () => ({
  useTemplates: () => ({ data: undefined, isLoading: false }),
  useCreateFromTemplate: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/lib/hooks/use-canvases", async () => {
  const { canvasListResponseSchema: schema } =
    await import("@/lib/api/response-schemas");
  return {
    canvasKeys: { all: ["canvases"] },
    useDuplicateCanvas: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useUpdateCanvas: () => ({ mutateAsync: vi.fn() }),
    useCanvases: () => {
      // The same parse the real hook runs on the list response.
      const page = schema.parse({
        canvases: raw.canvases,
        pagination: {
          total: raw.canvases.length,
          limit: 24,
          offset: 0,
          hasMore: false,
        },
      });
      return {
        data: { pages: [page] },
        isLoading: false,
        error: null,
        hasNextPage: false,
        fetchNextPage: vi.fn(),
        isFetchingNextPage: false,
      };
    },
    useCreateCanvas: () => ({ mutateAsync: vi.fn(), isPending: false }),
  };
});
vi.mock("@/lib/hooks/use-workspaces", () => ({
  useWorkspace: () => ({ data: undefined }),
  useAssignCanvasToWorkspace: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/lib/theme-context", () => ({
  useThemeMode: () => ({ mode: "light", toggleTheme: vi.fn() }),
}));
vi.mock("@/features/dashboard/components/ActivityFeed", () => ({
  ActivityFeed: () => null,
}));

import { DashboardContent } from "@/features/dashboard/components/DashboardContent";

let n = 0;
function canvas(
  name: string,
  isPublic: boolean,
  access: { people: number; invited: number },
) {
  n += 1;
  return {
    id: `ccanvas0000${n}`,
    name,
    userId: "cuser0000001",
    workspaceId: null,
    zoomLevel: 1,
    panX: 0,
    panY: 0,
    thumbnailKey: null,
    thumbnailRevision: "0",
    isPublic,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: new Date().toISOString(),
    access,
  };
}

afterEach(cleanup);

function chipsOf(name: string) {
  const card = screen.getByText(name).closest(".MuiCard-root") as HTMLElement;
  return ["Public", "Shared", "Invited"].filter(
    (label) => within(card).queryByText(label) !== null,
  );
}

describe("dashboard canvas access (IMP-169)", () => {
  it("shows private, invited, shared and public states from the list", () => {
    raw.canvases = [
      canvas("Just mine", false, { people: 0, invited: 0 }),
      canvas("Waiting on Ana", false, { people: 0, invited: 1 }),
      canvas("With Ana", false, { people: 1, invited: 0 }),
      canvas("On the web", true, { people: 0, invited: 0 }),
      canvas("Ana gone", false, { people: 0, invited: 0 }),
    ];
    expect(() =>
      canvasListResponseSchema.parse({
        canvases: raw.canvases,
        pagination: { total: 5, limit: 24, offset: 0, hasMore: false },
      }),
    ).not.toThrow();
    render(<DashboardContent />);
    expect(chipsOf("Just mine")).toEqual([]);
    expect(chipsOf("Waiting on Ana")).toEqual(["Invited"]);
    expect(chipsOf("With Ana")).toEqual(["Shared"]);
    expect(chipsOf("On the web")).toEqual(["Public"]);
    // After the only person is removed the card is private again.
    expect(chipsOf("Ana gone")).toEqual([]);
  });
});
