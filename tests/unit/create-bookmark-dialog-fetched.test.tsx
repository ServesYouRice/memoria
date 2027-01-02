// @vitest-environment happy-dom
/** A link saved with its page's own title may follow the page later. */
import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ mutateAsync: vi.fn(async () => undefined) }));
vi.mock("@/lib/hooks/use-canvas-items", () => ({
  useCreateCanvasItem: () => ({ mutateAsync: hooks.mutateAsync }),
}));
vi.mock("@/lib/hooks/use-debounce", () => ({
  useDebounce: <T,>(value: T) => value,
}));

import { CreateBookmarkDialog } from "@/features/canvas/components/CreateBookmarkDialog";
import { parseCanvasItemContent } from "@/lib/validation/canvas-item";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("what the page gave", () => {
  it("is noted when a link is added with its preview", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ title: "Menu", description: "Dishes" }),
      })),
    );
    render(
      <CreateBookmarkDialog open onClose={() => undefined} canvasId="c1" />,
    );
    fireEvent.change(screen.getByRole("textbox", { name: /url/i }), {
      target: { value: "https://example.com/a" },
    });
    await screen.findByText("Menu");
    fireEvent.click(screen.getByRole("button", { name: /create bookmark/i }));
    await waitFor(() => expect(hooks.mutateAsync).toHaveBeenCalledTimes(1));
    const [[saved]] = hooks.mutateAsync.mock.calls as unknown as [
      [{ content: object }],
    ];
    expect(saved.content).toMatchObject({
      title: "Menu",
      fetched: { title: "Menu", description: "Dishes" },
    });
  });

  it("is held to the limits of the fields, and nothing else gets in", () => {
    const parse = (fetched: unknown) =>
      (
        parseCanvasItemContent("BOOKMARK", {
          url: "https://example.com/a",
          title: "Mine",
          fetched,
        }) as { title: string; fetched?: unknown }
      ).fetched;
    expect(parse({ title: "x".repeat(501) })).toBeUndefined();
    expect(parse("no object")).toBeUndefined();
    expect(
      parse({ title: "Menu", image: "javascript:alert(1)", url: "x" }),
    ).toEqual({ title: "Menu" });
  });
});
