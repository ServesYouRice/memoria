// @vitest-environment happy-dom
/** A pasted picture shows up by itself once its file has been copied. */
import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("react-konva", () => {
  const Box = ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  );
  const Picture = () => <div data-testid="picture" />;
  return { Group: Box, Rect: Box, Circle: Box, Text: Box, Image: Picture };
});

import { ImageItem } from "@/features/canvas/components/ImageItem";
import { NO_CANVAS_CAPABILITIES, type CanvasItem } from "@/types/canvas";

const loads: Array<{ src: string; onload: () => void; onerror: () => void }> =
  [];
beforeEach(() => {
  loads.length = 0;
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubGlobal(
    "Image",
    class {
      constructor() {
        loads.push(this as never);
      }
    },
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const show = (url: string) =>
  render(
    <ImageItem
      item={
        {
          id: "i1",
          type: "IMAGE",
          positionX: 0,
          positionY: 0,
          width: 200,
          height: 100,
          content: { url, filename: "a.png" },
        } as unknown as CanvasItem
      }
      isSelected={false}
      capabilities={NO_CANVAS_CAPABILITIES}
      onSelect={() => undefined}
      onContextMenu={() => undefined}
      onCommitGeometry={() => undefined}
    />,
  );
const fail = async () => {
  await act(async () => loads.at(-1)!.onerror());
  await act(async () => vi.advanceTimersByTime(10_000));
};

it("asks again for an upload that does not open yet, a few times", async () => {
  const view = show("/api/v1/uploads/file1");
  await fail();
  expect(loads).toHaveLength(2);
  await act(async () => loads.at(-1)!.onload());
  expect(view.queryByTestId("picture")).not.toBeNull();

  cleanup();
  loads.length = 0;
  show("/api/v1/uploads/gone");
  for (let n = 0; n < 6; n += 1) await fail();
  expect(loads).toHaveLength(4);
});

it("does not ask another site again", async () => {
  show("https://example.com/a.png");
  await fail();
  expect(loads).toHaveLength(1);
});
