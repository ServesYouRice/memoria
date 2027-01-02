// @vitest-environment happy-dom
/**
 * IMP-046 — the version history panel lists automatic and manual versions,
 * previews one read-only, and offers restore only to people who may restore.
 */

import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const hooks = vi.hoisted(() => ({
  useCanvasVersionHistory: vi.fn(),
  useCanvasVersion: vi.fn(),
  restore: vi.fn(),
  create: vi.fn(),
}));

vi.mock("@/lib/hooks/use-canvas-versions", () => ({
  useCanvasVersionHistory: hooks.useCanvasVersionHistory,
  useCanvasVersion: hooks.useCanvasVersion,
  useRestoreVersion: () => ({ mutateAsync: hooks.restore }),
  useCreateVersion: () => ({ mutateAsync: hooks.create, isPending: false }),
}));

vi.mock("sonner", () => ({ toast: { info: vi.fn() } }));

import { toast } from "sonner";
import { VersionHistoryDialog } from "@/features/canvas/components/VersionHistoryDialog";

const versions = [
  {
    id: "v-auto",
    name: "Auto-save 2026-08-25 14:30 UTC",
    kind: "AUTO",
    createdAt: "2026-08-25T14:30:00.000Z",
    createdBy: null,
  },
  {
    id: "v-manual",
    name: "Before the workshop",
    kind: "MANUAL",
    createdAt: "2026-08-24T09:00:00.000Z",
    createdBy: { id: "u1", name: "Ada" },
  },
];

const snapshots: Record<string, unknown> = {
  "v-auto": {
    items: [
      {
        id: "n1",
        type: "NOTE",
        positionX: 0,
        positionY: 0,
        width: 200,
        height: 120,
        zIndex: 0,
        content: { text: "Auto note" },
      },
    ],
  },
  "v-manual": { items: [] },
};

function renderDialog(canRestore: boolean, onClose = vi.fn()) {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <VersionHistoryDialog
        open
        onClose={onClose}
        canvasId="canvas-1"
        canRestore={canRestore}
      />
    </QueryClientProvider>,
  );
  return onClose;
}

beforeEach(() => {
  hooks.useCanvasVersionHistory.mockReturnValue({
    data: { pages: [{ versions, pagination: { hasMore: false } }] },
    isLoading: false,
    error: null,
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
  });
  hooks.useCanvasVersion.mockImplementation(
    (_canvasId: string, versionId?: string) => ({
      data: versionId
        ? {
            ...versions.find((v) => v.id === versionId),
            snapshot: snapshots[versionId],
          }
        : undefined,
      isLoading: false,
      error: null,
    }),
  );
  hooks.restore.mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("VersionHistoryDialog", () => {
  it("lists automatic and manual versions with their author", () => {
    renderDialog(true);
    const list = screen.getByRole("list", { name: "Versions" });
    const items = within(list).getAllByRole("button");
    expect(items).toHaveLength(2);
    expect(within(items[0]).getByText("Automatic snapshot")).toBeTruthy();
    expect(within(items[0]).getByText("Auto")).toBeTruthy();
    expect(within(items[1]).getByText("Before the workshop")).toBeTruthy();
    expect(within(items[1]).getByText("Saved")).toBeTruthy();
    expect(within(items[1]).getByText(/by Ada/)).toBeTruthy();
  });

  it("previews the selected version read-only", () => {
    renderDialog(true);
    // Newest is selected first, and shows its note.
    expect(
      screen.getByRole("img", { name: /Read-only preview of .*1 item/ }),
    ).toBeTruthy();
    expect(screen.getAllByText("Auto note").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByText("Before the workshop"));
    expect(hooks.useCanvasVersion).toHaveBeenLastCalledWith(
      "canvas-1",
      "v-manual",
      true,
    );
    expect(screen.getByText("This version has no items")).toBeTruthy();
  });

  it("asks for the kind filter the user picks", () => {
    renderDialog(true);
    fireEvent.click(screen.getByRole("button", { name: "Saved" }));
    expect(hooks.useCanvasVersionHistory).toHaveBeenLastCalledWith(
      "canvas-1",
      "MANUAL",
      true,
    );
  });

  it("restores the selected version after confirmation", async () => {
    const onClose = renderDialog(true);
    fireEvent.click(screen.getByText("Before the workshop"));
    fireEvent.click(
      screen.getByRole("button", { name: "Restore this version" }),
    );
    const confirm = await screen.findByRole("button", { name: "Restore" });
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(hooks.restore).toHaveBeenCalledWith({
        canvasId: "canvas-1",
        versionId: "v-manual",
        keepCurrent: true,
      }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("offers restoring without saving only after a full history stops it (IMP-160)", async () => {
    const full = Object.assign(new Error("Version history is full."), {
      code: "version-history-full",
    });
    hooks.restore.mockRejectedValueOnce(full).mockResolvedValueOnce({});
    const onClose = renderDialog(true);
    fireEvent.click(
      screen.getByRole("button", { name: "Restore this version" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    const discard = await screen.findByRole("button", {
      name: "Restore without saving",
    });
    expect(screen.getByText(/Version history is full\./)).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(discard);
    await waitFor(() =>
      expect(hooks.restore).toHaveBeenLastCalledWith(
        expect.objectContaining({ keepCurrent: false }),
      ),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("says how many cards a restore left on another canvas", async () => {
    hooks.restore.mockResolvedValueOnce({ movedItemCount: 2 });
    renderDialog(true);
    fireEvent.click(
      screen.getByRole("button", { name: "Restore this version" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        expect.stringContaining("2 cards were moved to another canvas"),
      ),
    );
  });

  it("sends one restore request when confirm is clicked twice", async () => {
    let finish: (value: unknown) => void = () => {};
    hooks.restore.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const onClose = renderDialog(true);
    fireEvent.click(screen.getByText("Before the workshop"));
    fireEvent.click(
      screen.getByRole("button", { name: "Restore this version" }),
    );
    const confirm = await screen.findByRole("button", { name: "Restore" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(hooks.restore).toHaveBeenCalled());
    fireEvent.click(confirm);
    expect(hooks.restore).toHaveBeenCalledTimes(1);
    finish({});
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(hooks.restore).toHaveBeenCalledTimes(1);
  });

  it("shows a restore failure instead of closing", async () => {
    hooks.restore.mockRejectedValue(new Error("Restore refused"));
    const onClose = renderDialog(true);
    fireEvent.click(
      screen.getByRole("button", { name: "Restore this version" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    expect(await screen.findByText("Restore refused")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("cannot confirm the restore again while it runs", async () => {
    let finish!: () => void;
    hooks.restore.mockImplementation(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    renderDialog(true);
    fireEvent.click(
      screen.getByRole("button", { name: "Restore this version" }),
    );
    const confirm = await screen.findByRole("button", { name: "Restore" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(hooks.restore).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect((confirm as HTMLButtonElement).disabled).toBe(true),
    );
    finish();
  });

  it("says when the canvas is too large for new versions (IMP-172)", () => {
    hooks.useCanvasVersionHistory.mockReturnValue({
      data: {
        pages: [
          {
            versions,
            pagination: { hasMore: false },
            coverage: {
              lastCapturedAt: null,
              estimatedBytes: 10 * 1024 * 1024,
              limitBytes: 8 * 1024 * 1024,
              tooLarge: true,
            },
          },
        ],
      },
      isLoading: false,
      error: null,
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
    });
    renderDialog(true);
    expect(
      screen.getByText(/New versions are not being saved/).textContent,
    ).toContain("about 10 MB, over the 8 MB");
  });

  it("offers viewers the preview but no restore or save", () => {
    renderDialog(false);
    expect(screen.getByRole("img", { name: /Read-only preview/ })).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Restore this version" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Save current version" }),
    ).toBeNull();
    expect(
      screen.getByText("Only owners and editors can restore a version."),
    ).toBeTruthy();
  });
});
