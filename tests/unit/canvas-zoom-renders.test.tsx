// @vitest-environment happy-dom
/**
 * IMP-103: a wheel zoom writes the live zoom to the canvas store on every
 * frame. Whoever listens to the whole store is rendered again each time, which
 * made zooming a full canvas stutter.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import React, { Profiler } from "react";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasAddBar } from "@/features/canvas/components/CanvasAddBar";
import { DrawingToolbar } from "@/features/canvas/components/DrawingToolbar";
import { useDrawingInteraction } from "@/features/canvas/hooks/use-drawing-interaction";
import { AppThemeProvider } from "@/lib/theme-context";
import { useCanvasStore } from "@/stores/canvasStore";

function zoomFrames() {
  for (const zoom of [0.9, 0.8, 0.7]) {
    act(() => useCanvasStore.getState().setZoom(zoom));
  }
}

afterEach(() => {
  cleanup();
  useCanvasStore.setState({ currentZoom: 1, activeTool: "select" });
});

describe("a zoom in flight", () => {
  it.each([
    [
      "the add bar",
      <CanvasAddBar
        key="bar"
        onAddNote={vi.fn()}
        onAddLink={vi.fn()}
        onAddImage={vi.fn()}
      />,
    ],
    ["the drawing tools", <DrawingToolbar key="tools" />],
  ])("does not render %s again", (_name, element) => {
    const onRender = vi.fn();
    render(
      <AppThemeProvider>
        <Profiler id="part" onRender={onRender}>
          {element}
        </Profiler>
      </AppThemeProvider>,
    );
    onRender.mockClear();
    zoomFrames();
    expect(onRender).not.toHaveBeenCalled();
  });

  it("does not run the board's drawing hook again", () => {
    const client = new QueryClient();
    let renders = 0;
    const { result } = renderHook(
      () => {
        renders += 1;
        return useDrawingInteraction({ canvasId: "c1", canCreateItems: true });
      },
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    const before = renders;
    zoomFrames();
    expect(renders).toBe(before);
    act(() => useCanvasStore.getState().setActiveTool("draw"));
    expect(renders).toBeGreaterThan(before);
    expect(result.current).toBeTruthy();
  });

  it("finds no canvas code that listens to the whole store", () => {
    const root = join(process.cwd(), "src/features/canvas");
    const whole = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/.test(file))
      .filter((file) =>
        /useCanvasStore\(\s*\)/.test(readFileSync(join(root, file), "utf8")),
      );
    expect(whole).toEqual([]);
  });
});
