// @vitest-environment happy-dom

import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  signOutAndRedirect: vi.fn(),
  confirmDiscardUnsynced: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/lib/auth-client", () => ({
  signOutAndRedirect: mocks.signOutAndRedirect,
  confirmDiscardUnsynced: mocks.confirmDiscardUnsynced,
}));
vi.mock("sonner", () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess },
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
  mocks.confirmDiscardUnsynced.mockReset().mockResolvedValue(true);
  mocks.toastError.mockReset();
  mocks.toastSuccess.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function submitPasswordChange() {
  render(
    <SettingsContent
      user={{ id: "u1", name: "Ada", email: "a@x.io" }}
      section="security"
    />,
  );
  fireEvent.change(screen.getByLabelText("Current password"), {
    target: { value: "old-password-123" },
  });
  fireEvent.change(screen.getByLabelText("New password"), {
    target: { value: "new-password-456" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
  });
}

describe("settings password change", () => {
  it("signs out to the login page after the server revokes every session", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === "/api/v1/users/change-password"
        ? respond(true, { message: "ok" })
        : respond(false, {}),
    );
    await submitPasswordChange();
    await waitFor(() =>
      expect(mocks.signOutAndRedirect).toHaveBeenCalledWith("/auth/login", {
        navigateOnError: true,
        // Unsynced edits were confirmed before the change (IMP-161).
        discardUnsynced: true,
      }),
    );
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      expect.stringMatching(/sign in/i),
    );
  });

  it("changes nothing when the person keeps their unsynced edits (IMP-161)", async () => {
    mocks.confirmDiscardUnsynced.mockResolvedValue(false);
    await submitPasswordChange();
    expect(mocks.confirmDiscardUnsynced).toHaveBeenCalledWith(
      "Changing your password",
    );
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/v1/users/change-password",
      expect.anything(),
    );
    expect(mocks.signOutAndRedirect).not.toHaveBeenCalled();
  });

  it("keeps the session and shows the error when the change fails", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === "/api/v1/users/change-password"
        ? respond(false, { detail: "Current password is incorrect" })
        : respond(false, {}),
    );
    await submitPasswordChange();
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Current password is incorrect",
      ),
    );
    expect(mocks.signOutAndRedirect).not.toHaveBeenCalled();
  });

  it("asks for the new password once, with a show/hide eye on each field (IMP-124)", () => {
    render(
      <SettingsContent
        user={{ id: "u1", name: "Ada", email: "a@x.io" }}
        section="security"
      />,
    );
    expect(screen.queryByLabelText("Confirm new password")).toBeNull();
    const current = screen.getByLabelText("Current password");
    const next = screen.getByLabelText("New password");
    expect(current.getAttribute("type")).toBe("password");
    expect(next.getAttribute("type")).toBe("password");
    expect(screen.getByText("Minimum 10 characters")).toBeTruthy();

    const save = screen.getByRole("button", { name: "Change password" });
    expect(save.hasAttribute("disabled")).toBe(true);
    fireEvent.change(current, { target: { value: "old-password-123" } });
    expect(save.hasAttribute("disabled")).toBe(true);
    fireEvent.change(next, { target: { value: "new-password-456" } });
    expect(save.hasAttribute("disabled")).toBe(false);

    const [showCurrent, showNew] = screen.getAllByRole("button", {
      name: "Show password",
    });
    fireEvent.click(showNew);
    expect(next.getAttribute("type")).toBe("text");
    expect(current.getAttribute("type")).toBe("password");
    fireEvent.click(showCurrent);
    expect(current.getAttribute("type")).toBe("text");
    expect(
      screen.getAllByRole("button", { name: "Hide password" }),
    ).toHaveLength(2);
    fireEvent.click(showNew);
    expect(next.getAttribute("type")).toBe("password");
  });
});
