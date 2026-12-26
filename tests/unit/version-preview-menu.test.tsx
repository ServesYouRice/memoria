// @vitest-environment happy-dom
/** A previewed version is read-only: its menu must not change the live canvas. */
import { readFileSync } from "node:fs";
import type { ComponentProps } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/dynamic", () => ({
  default: (load: () => Promise<unknown>) => {
    const isHistory = String(load).includes("VersionHistoryDialog");
    return function DynamicStub({ canRestore }: { canRestore?: boolean }) {
      return isHistory ? <p>{`restore: ${canRestore}`}</p> : null;
    };
  },
}));
vi.mock("@/lib/theme-context", () => ({
  useThemeMode: () => ({ mode: "light", toggleTheme: vi.fn() }),
}));

import { CanvasDialogs } from "@/features/canvas/components/CanvasDialogs";
import { resolveBoardCapabilities } from "@/features/canvas/hooks/time-machine-capabilities";
import { ItemType, resolveCanvasCapabilities } from "@/types/canvas";

afterEach(cleanup);

function renderDialogs(previewing: boolean) {
  const props = {
    ...resolveBoardCapabilities(resolveCanvasCapabilities("OWNER"), previewing),
    canvasId: "canvas-1",
    canvasName: "Canvas",
    items: [
      {
        id: "note-1",
        type: ItemType.NOTE,
        content: { text: "hi", color: "blue" },
        version: 1,
      },
    ],
    contextMenuPosition: { x: 1, y: 1, itemId: "note-1" },
    setContextMenuPosition: vi.fn(),
    selectedTags: [],
    onCopy: vi.fn(),
  } as unknown as ComponentProps<typeof CanvasDialogs>;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CanvasDialogs {...props} />
    </QueryClientProvider>,
  );
}

const offered = () => ({
  colours: screen.queryByRole("group", { name: "Note colour" }) !== null,
  duplicate: screen.queryByRole("menuitem", { name: "Duplicate" }) !== null,
  delete: screen.queryByRole("menuitem", { name: "Delete" }) !== null,
  copy: screen.queryByRole("menuitem", { name: "Copy" }) !== null,
});

it("gets the board's own flags, not those of the live canvas", () => {
  const board = readFileSync(
    "src/features/canvas/components/CanvasBoard.tsx",
    "utf8",
  );
  const props = board.slice(board.indexOf("<CanvasDialogs"));
  expect(props).toMatch(
    /^<CanvasDialogs[^>]*?capabilities=\{capabilities\}\s+canRestore=\{canRestore\}/,
  );
});

describe("item menu while a version is previewed", () => {
  it("offers nothing that writes, and keeps restore", () => {
    renderDialogs(true);
    expect(offered()).toEqual({
      colours: false,
      duplicate: false,
      delete: false,
      copy: true,
    });
    expect(screen.getByText("restore: true")).toBeTruthy();
  });

  it("offers them on the live canvas", () => {
    renderDialogs(false);
    expect(offered()).toEqual({
      colours: true,
      duplicate: true,
      delete: true,
      copy: true,
    });
  });
});
