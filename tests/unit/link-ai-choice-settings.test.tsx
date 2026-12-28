// @vitest-environment happy-dom
/**
 * IMP-170 — sending saved links to the AI provider is its own switch, off
 * until chosen, and says where the data goes before it is turned on. Keeping
 * page details and text is a separate switch that sends nothing to AI.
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

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { LinkEnrichmentSettings } from "@/app/(signed-in)/settings/LinkEnrichmentSettings";

const fetchMock = vi.fn();

function settings(overrides: Record<string, unknown> = {}) {
  return {
    autoEnrichLinks: true,
    aiEnrichLinks: false,
    aiConfigured: true,
    aiProvider: "openai",
    aiSource: "user",
    webArchiveAvailable: false,
    taggingRules: "",
    ...overrides,
  };
}

describe("AI for saved links (IMP-170)", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("is off, separate from keeping page text, and names what is sent where", async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => ({
      ok: true,
      json: async () =>
        init?.method === "PATCH"
          ? settings(JSON.parse(String(init.body)))
          : settings(),
    }));
    await act(async () => {
      render(<LinkEnrichmentSettings />);
    });
    const keep = await screen.findByRole("switch", {
      name: "Keep page details and text",
    });
    const ai = screen.getByRole("switch", {
      name: "Title, tag and summarize links with AI",
    });
    expect((keep as HTMLInputElement).checked).toBe(true);
    expect((ai as HTMLInputElement).checked).toBe(false);
    expect(document.body.textContent).toContain("openai");
    expect(document.body.textContent).toMatch(/address.*page text/);

    await act(async () => {
      fireEvent.click(ai);
    });
    const patch = fetchMock.mock.calls.find(
      ([, init]) => init?.method === "PATCH",
    );
    expect(JSON.parse(String(patch![1].body))).toEqual({
      aiEnrichLinks: true,
    });
  });

  it("cannot be turned on without an AI provider", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => settings({ aiConfigured: false, aiProvider: null }),
    });
    await act(async () => {
      render(<LinkEnrichmentSettings />);
    });
    const ai = await screen.findByRole("switch", {
      name: "Title, tag and summarize links with AI",
    });
    expect((ai as HTMLInputElement).disabled).toBe(true);
  });
});
