// @vitest-environment happy-dom
/**
 * IMP-169: before an invitation goes out, the share dialog says what each
 * role can see, earlier versions included; people and current access come
 * first, then the public link, then embeds; changes refresh the dashboard.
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
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));

vi.mock("@/stores/confirmStore", () => ({
  confirmDialog: vi.fn(async () => true),
}));
vi.mock("@/features/canvas/components/EmbedManager", () => ({
  EmbedManager: () => <h3>Embeds</h3>,
}));

import { ShareDialog } from "@/features/canvas/components/ShareDialog";

const CANVAS = "canvas-1";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let shares: Array<Record<string, unknown>>;

beforeEach(() => {
  shares = [
    {
      id: "share-1",
      email: "ana@example.com",
      role: "VIEW",
      createdAt: "2026-11-01T00:00:00.000Z",
    },
  ];
  mocks.fetch.mockReset();
  mocks.fetch.mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === `/api/v1/canvases/${CANVAS}/share` && method === "GET") {
        return json({ shares, invitations: [] });
      }
      if (url === `/api/v1/canvases/${CANVAS}`) {
        return json({ isPublic: true, shareToken: "tok" });
      }
      if (
        url === `/api/v1/canvases/${CANVAS}/share/share-1` &&
        method === "DELETE"
      ) {
        shares = [];
        return json({ success: true });
      }
      return json({}, 404);
    },
  );
  vi.stubGlobal("fetch", mocks.fetch);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderDialog(client = new QueryClient()) {
  render(
    <QueryClientProvider client={client}>
      <ShareDialog
        open
        onClose={() => undefined}
        canvasId={CANVAS}
        canvasName="Board"
      />
    </QueryClientProvider>,
  );
  return client;
}

describe("ShareDialog access and history (IMP-169)", () => {
  it("explains history access for each role before inviting", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog");
    const role = within(dialog).getByRole("combobox", {
      name: "Canvas access role",
    });
    const hint = () =>
      document.getElementById(
        role.getAttribute("aria-describedby")!.split(" ").at(-1)!,
      )?.textContent;
    expect(hint()).toBe("Can open the canvas and see its earlier versions.");
    for (const [option, text] of [
      [
        "Comment",
        "Can open the canvas, see its earlier versions and add comments.",
      ],
      ["Edit", "Can change items, and save or restore earlier versions."],
    ] as const) {
      fireEvent.mouseDown(role);
      fireEvent.click(await screen.findByRole("option", { name: option }));
      await waitFor(() => expect(hint()).toBe(text));
    }
  });

  it("puts people and current access before the link and embeds", async () => {
    renderDialog();
    await screen.findByText("ana@example.com");
    await waitFor(() =>
      expect(
        screen.getByText("You and 1 person, plus anyone with the link."),
      ).toBeTruthy(),
    );
    const headings = screen
      .getAllByRole("heading", { level: 3 })
      .map((heading) => heading.textContent);
    expect(headings).toEqual(["People", "Public link", "Embeds"]);
  });

  it("refreshes the dashboard list after access is revoked", async () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    renderDialog(client);
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Revoke access for ana@example.com",
      }),
    );
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["canvases"] }),
    );
    await waitFor(() =>
      expect(
        screen.getByText("Only you, plus anyone with the link."),
      ).toBeTruthy(),
    );
  });
});
