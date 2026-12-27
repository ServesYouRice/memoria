// @vitest-environment happy-dom
/** Who can see a canvas, on its dashboard card and in its header. */
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/lib/theme-context", () => ({
  useThemeMode: () => ({ mode: "light", toggleTheme: vi.fn() }),
}));
vi.mock("@/features/canvas/components/ShareDialog", () => ({
  ShareDialog: () => null,
}));
vi.mock("@/features/canvas/components/MeetingTimer", () => ({
  MeetingTimer: () => null,
}));

import { CanvasHeader } from "@/features/canvas/components/CanvasHeader";
import { CanvasCard } from "@/features/dashboard/components/CanvasCard";

const NOBODY = { people: 0, invited: 0, embeds: 0 };

afterEach(cleanup);

function shown() {
  return screen.getByTestId("canvas-access").textContent;
}

describe.each([
  ["private", false, NOBODY, "Private"],
  ["invited", false, { ...NOBODY, invited: 1 }, "1 invited"],
  ["accepted", false, { ...NOBODY, people: 2 }, "Shared with 2"],
  ["public", true, NOBODY, "Public link"],
  ["embedded", false, { ...NOBODY, embeds: 1 }, "Embedded"],
  [
    "public and shared",
    true,
    { ...NOBODY, people: 1 },
    "Public linkShared with 1",
  ],
])("a canvas that is %s", (_name, isPublic, access, text) => {
  it("reads the same on the card and in the header", () => {
    render(<CanvasCard name="Plans" isPublic={isPublic} access={access} />);
    expect(shown()).toBe(text);
    cleanup();
    const fn = () => {};
    render(
      <CanvasHeader
        canvasId="c1"
        canvasName="Plans"
        onCanvasNameChange={fn}
        zoom={1}
        onZoomChange={fn}
        onFitToScreen={fn}
        isPublic={isPublic}
        access={access}
      />,
    );
    expect(shown()).toBe(text);
  });
});

it("says nothing on the card of someone else's canvas", () => {
  render(<CanvasCard name="Theirs" />);
  expect(screen.queryByTestId("canvas-access")).toBeNull();
});
