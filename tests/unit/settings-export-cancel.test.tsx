// @vitest-environment happy-dom

import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  signOutAndRedirect: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toastInfo: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/lib/auth-client", () => ({
  signOutAndRedirect: mocks.signOutAndRedirect,
}));
vi.mock("sonner", () => ({
  toast: {
    error: mocks.toastError,
    success: mocks.toastSuccess,
    info: mocks.toastInfo,
    loading: () => "loading",
    dismiss: () => {},
  },
}));
vi.mock("@/lib/theme-context", () => ({
  useThemeMode: () => ({ mode: "light", toggleTheme: vi.fn() }),
}));
const { Stub } = vi.hoisted(() => ({ Stub: () => null }));
vi.mock("@/features/agents/components/AgentControlCenter", () => ({
  AgentControlCenter: Stub,
}));
vi.mock("@/features/auth/components/SecuritySettings", () => ({
  SecuritySettings: Stub,
}));
vi.mock("@/app/(signed-in)/settings/NotificationPreferences", () => ({
  NotificationPreferences: Stub,
}));
vi.mock("@/app/(signed-in)/settings/AiProviderSettings", () => ({
  AiProviderSettings: Stub,
}));
vi.mock("@/app/(signed-in)/settings/LinkEnrichmentSettings", () => ({
  LinkEnrichmentSettings: Stub,
}));
vi.mock("@/app/(signed-in)/settings/AutoFileSettings", () => ({
  AutoFileSettings: Stub,
}));
vi.mock("@/app/(signed-in)/settings/WeeklyRecapSettings", () => ({
  WeeklyRecapSettings: Stub,
}));

import { SettingsContent } from "@/app/(signed-in)/settings/SettingsContent";

const fetchMock = vi.fn();

function respond(ok: boolean, body: unknown) {
  return { ok, status: ok ? 200 : 400, json: async () => body };
}

beforeEach(() => {
  mocks.signOutAndRedirect.mockReset().mockResolvedValue(undefined);
  mocks.toastError.mockReset();
  mocks.toastSuccess.mockReset();
  mocks.toastInfo.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const LIST = "/api/v1/users/account/exports";

function entry(overrides: Record<string, unknown> = {}) {
  return {
    id: "exp-1",
    status: "RUNNING",
    byteSize: null,
    lastError: null,
    cancelRequestedAt: null,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    createdAt: new Date().toISOString(),
    downloadReady: false,
    ...overrides,
  };
}

function routeFetch(
  deleteResult: () => Promise<unknown>,
  list: () => unknown[] = () => [],
) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === LIST && init?.method === "POST") return respond(true, entry());
    if (url === LIST) return respond(true, { exports: list() });
    if (url === `${LIST}/exp-1` && init?.method === "DELETE") {
      return deleteResult();
    }
    return respond(false, {});
  });
}

async function startExport() {
  render(
    <SettingsContent
      user={{ id: "u1", name: "Ada", email: "a@x.io" }}
      section="data"
    />,
  );
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: "Download account data" }),
    );
  });
  return screen.findByRole("button", { name: "Cancel export" });
}

describe("account export cancellation", () => {
  it("says that older downloads can miss entries", async () => {
    routeFetch(async () => respond(true, {}));
    render(
      <SettingsContent
        user={{ id: "u1", name: "Ada", email: "a@x.io" }}
        section="data"
      />,
    );
    expect(
      await screen.findByText(
        /Older downloads can miss some entries.*download your data again/,
      ),
    ).toBeTruthy();
  });

  it.each([
    ["a 500 response", async () => respond(false, { detail: "boom" })],
    [
      "a network failure",
      async () => {
        throw new TypeError("Failed to fetch");
      },
    ],
  ])("keeps the export and reports an error on %s", async (_label, result) => {
    routeFetch(result);
    const cancel = await startExport();
    await act(async () => {
      fireEvent.click(cancel);
    });
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.toastInfo).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Cancel export" })).toBeTruthy();
  });

  it("reports cancellation once after the server confirms it", async () => {
    routeFetch(async () => respond(true, { status: "CANCELLED" }));
    const cancel = await startExport();
    await act(async () => {
      fireEvent.click(cancel);
    });
    await waitFor(() =>
      expect(mocks.toastInfo).toHaveBeenCalledWith("Account export cancelled"),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Cancel export" }),
      ).toBeNull(),
    );
    expect(mocks.toastInfo).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});

describe("recent account exports", () => {
  const renderData = async () => {
    render(
      <SettingsContent
        user={{ id: "u1", name: "Ada", email: "a@x.io" }}
        section="data"
      />,
    );
    return screen.findByRole("list", { name: "Recent account exports" });
  };

  it("offers a finished export again after a reload", async () => {
    routeFetch(
      async () => respond(false, {}),
      () => [
        entry({
          status: "COMPLETED",
          byteSize: String(3 * 1024 * 1024),
          downloadReady: true,
        }),
        entry({ id: "exp-0", status: "EXPIRED" }),
        entry({ id: "exp-c", status: "CANCELLED", cancelRequestedAt: "x" }),
        entry({ id: "exp-f", status: "FAILED", lastError: "Too large" }),
      ],
    );
    const list = await renderData();
    const links = within(list).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      `${LIST}/exp-1/download`,
    ]);
    expect(list.textContent).toContain("Ready: 3.0 MB, available until");
    expect(list.textContent).toContain("Expired, the file is removed");
    expect(list.textContent).toContain("Could not be prepared: Too large");
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    // A finished export blocks nothing, and coming back downloads nothing.
    expect(
      screen
        .getByRole("button", { name: "Download account data" })
        .hasAttribute("disabled"),
    ).toBe(false);
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("follows an export that was already running, and can cancel it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let status = "RUNNING";
      routeFetch(
        async () => respond(true, {}),
        () => [entry({ status, downloadReady: status === "COMPLETED" })],
      );
      const list = await renderData();
      expect(
        within(list).getByRole("button", { name: "Cancel export" }),
      ).toBeTruthy();
      status = "COMPLETED";
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_100);
      });
      expect(within(list).getByRole("link")).toBeTruthy();
      const calls = fetchMock.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(fetchMock.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("downloads the export asked for on this page once it is ready", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const clicked = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    try {
      let asked = false;
      routeFetch(
        async () => respond(true, {}),
        () =>
          asked ? [entry({ status: "COMPLETED", downloadReady: true })] : [],
      );
      await startExport();
      asked = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_100);
      });
      expect(clicked).toHaveBeenCalledTimes(1);
      expect(mocks.toastSuccess).toHaveBeenCalledTimes(1);
    } finally {
      clicked.mockRestore();
      vi.useRealTimers();
    }
  });

  it("hands the finished export to the share sheet on an iPhone", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const clicked = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    const share = vi.fn(async () => {});
    vi.stubGlobal("navigator", {
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)",
      maxTouchPoints: 5,
      share,
      canShare: () => true,
    });
    try {
      let asked = false;
      routeFetch(
        async () => respond(true, {}),
        () =>
          asked
            ? [
                entry({
                  status: "COMPLETED",
                  downloadReady: true,
                  byteSize: "2048",
                }),
              ]
            : [],
      );
      const listed = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (...args: unknown[]) =>
        String(args[0]).endsWith("/download")
          ? new Response("gz", { status: 200 })
          : listed(...args),
      );
      await startExport();
      asked = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_100);
      });
      await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
      const [{ files }] = share.mock.calls[0] as unknown as [{ files: File[] }];
      expect(files[0]!.name).toMatch(
        /^memoria-account-\d{4}-\d\d-\d\d\.jsonl\.gz$/,
      );
      expect(clicked).not.toHaveBeenCalled();
    } finally {
      clicked.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("says so when the list cannot be read", async () => {
    fetchMock.mockImplementation(async () => respond(false, {}));
    render(
      <SettingsContent
        user={{ id: "u1", name: "Ada", email: "a@x.io" }}
        section="data"
      />,
    );
    expect(
      await screen.findByText("Could not load your recent exports."),
    ).toBeTruthy();
  });
});
