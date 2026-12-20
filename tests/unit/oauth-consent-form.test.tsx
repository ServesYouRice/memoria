// @vitest-environment happy-dom
/**
 * IMP-164 — the connected-app consent screen starts with no canvases picked,
 * can be searched, counts and clears the selection, keeps picked canvases in
 * view while searching, and asks for the access level separately.
 */
import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConsentForm } from "@/app/oauth/authorize/ConsentForm";

const fetchMock = vi.fn();

function canvases(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `c${index}`,
    name:
      index === 0
        ? "A very long canvas name that keeps going and going without stopping anywhere soon"
        : `Canvas ${index}`,
  }));
}

function renderForm(count: number) {
  return render(
    <ConsentForm
      ticket="t"
      clientName="Helper"
      redirectHost="app.example"
      canvases={canvases(count)}
    />,
  );
}

function allowButton() {
  return screen.getByRole("button", { name: "Allow access" });
}

describe("connected-app consent (IMP-164)", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ redirectTo: "https://app.example/cb" }),
    });
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("starts with nothing picked and read-only access", () => {
    renderForm(50);
    expect(
      screen
        .getAllByRole("checkbox")
        .filter((box) => (box as HTMLInputElement).checked),
    ).toHaveLength(0);
    expect(screen.getByText("0 of 50 selected")).toBeTruthy();
    expect((allowButton() as HTMLButtonElement).disabled).toBe(true);
    expect(
      (screen.getByRole("radio", { name: /^Read only/ }) as HTMLInputElement)
        .checked,
    ).toBe(true);
  });

  it("searches, keeps picked canvases in view, counts and clears", () => {
    renderForm(200);
    expect(screen.getAllByRole("checkbox")).toHaveLength(200);
    fireEvent.click(screen.getByRole("checkbox", { name: "Canvas 7" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Find a canvas" }), {
      target: { value: "canvas 12" },
    });
    const names = screen
      .getAllByRole("checkbox")
      .map(
        (box) =>
          box.getAttribute("aria-label") ?? box.closest("label")?.textContent,
      );
    expect(names).toContain("Canvas 7");
    expect(names).toContain("Canvas 12");
    expect(names).not.toContain("Canvas 13");
    expect(screen.getByText("1 of 200 selected")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.getByText("0 of 200 selected")).toBeTruthy();
  });

  it("sends the picked canvases and the chosen access level", async () => {
    renderForm(1);
    fireEvent.click(screen.getAllByRole("checkbox")[0]!);
    fireEvent.click(screen.getByRole("radio", { name: /^Also edit/ }));
    await act(async () => {
      fireEvent.click(allowButton());
    });
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1].body));
    expect(body).toMatchObject({
      approve: true,
      canvasIds: ["c0"],
      access: "edit",
    });
  });

  it("says so when there are no canvases", () => {
    renderForm(0);
    expect(screen.getByText(/You have no canvases yet/)).toBeTruthy();
    expect((allowButton() as HTMLButtonElement).disabled).toBe(true);
  });
});
