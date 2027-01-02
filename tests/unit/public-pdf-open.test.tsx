// @vitest-environment happy-dom
/** "Open" on a PDF card works for readers of a public link or an embed. */
import React, { Suspense } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-konva", () => {
  const Box = ({
    children,
    name,
    onClick,
  }: {
    children?: React.ReactNode;
    name?: string;
    onClick?: (event: object) => void;
  }) => (
    <div data-testid={name} onClick={() => onClick?.({})}>
      {children}
    </div>
  );
  return Object.fromEntries(
    [
      "Arrow",
      "Circle",
      "Group",
      "Image",
      "Layer",
      "Line",
      "Rect",
      "RegularPolygon",
      "Shape",
      "Stage",
      "Star",
      "Text",
    ].map((name) => [name, Box]),
  );
});
vi.mock("use-image", () => ({ default: () => [undefined] }));
vi.mock("@/features/canvas/components/GridOverlay", () => ({
  DotOverlay: () => null,
}));
vi.mock("@/lib/api/response-schemas", () => ({
  publicCanvasShareResponseSchema: { parse: (value: unknown) => value },
}));

import SharePage from "@/app/share/[token]/page";
import { EmbedViewer } from "@/app/embed/[token]/EmbedViewer";
import { embedUploadAccess } from "@/lib/embeds/assets";
import type { CanvasItem } from "@/types/canvas";

const items = [
  {
    id: "i1",
    type: "PDF",
    positionX: 0,
    positionY: 0,
    width: 300,
    height: 130,
    zIndex: 0,
    tags: [],
    content: { assetId: "file1", filename: "a.pdf", size: 7 },
  },
] as unknown as CanvasItem[];

const open = vi.fn();
beforeEach(() => {
  open.mockReset();
  vi.stubGlobal("open", open);
  window.open = open as never;
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            canvas: { id: "c1", name: "P", zoomLevel: 1, panX: 0, panY: 0 },
            items,
            hasMore: false,
          }),
        ),
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Presses the card's button, and returns what both ways to open it ask for. */
async function opened() {
  fireEvent.click(await screen.findByTestId("pdf-open"));
  const link = screen.getByRole("link", { name: /open pdf/i, hidden: true });
  return [open.mock.calls[0]?.[0], link.getAttribute("href")];
}

describe("a PDF card on a page without a session", () => {
  it("carries the public link's token", async () => {
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <SharePage params={Promise.resolve({ token: "tok" })} />
        </Suspense>,
      );
    });
    const url = "/api/v1/uploads/file1?share=tok";
    expect(await opened()).toEqual([url, url]);
  });

  it("carries the embed's token", async () => {
    render(
      <EmbedViewer
        name="P"
        zoomLevel={1}
        panX={0}
        panY={0}
        items={items}
        uploadAccess={embedUploadAccess("emb")}
      />,
    );
    const url = "/api/v1/uploads/file1?embed=emb";
    expect(await opened()).toEqual([url, url]);
  });
});
