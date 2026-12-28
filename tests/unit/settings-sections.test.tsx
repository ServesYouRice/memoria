// @vitest-environment happy-dom
/**
 * IMP-086: Settings shows one group at a time, each at its own address, with
 * a side menu, a short intro, and reasons beside greyed-out buttons.
 */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const replace = vi.hoisted(() => vi.fn());
const Stub = vi.hoisted(() => () => null);
const apiKeys = vi.hoisted(() => ({
  keys: [] as Array<Record<string, unknown>>,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace, refresh: vi.fn() }),
}));
vi.mock("@/lib/auth-client", () => ({ signOutAndRedirect: vi.fn() }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/lib/theme-context", () => ({
  useThemeMode: () => ({ mode: "light", toggleTheme: vi.fn() }),
}));
vi.mock("@/features/agents/components/AgentControlCenter", () => ({
  AgentControlCenter: () => <div>AI helpers and history</div>,
}));
vi.mock("@/features/auth/components/SecuritySettings", () => ({
  SecuritySettings: Stub,
}));
vi.mock("@/app/(signed-in)/settings/NotificationPreferences", () => ({
  NotificationPreferences: () => <div>Notification choices</div>,
}));
vi.mock("@/app/(signed-in)/settings/AiProviderSettings", () => ({
  AiProviderSettings: () => <div>AI provider choices</div>,
}));
vi.mock("@/app/(signed-in)/settings/LinkEnrichmentSettings", () => ({
  LinkEnrichmentSettings: Stub,
}));
vi.mock("@/app/(signed-in)/settings/AutoFileSettings", () => ({
  AutoFileSettings: Stub,
}));
vi.mock("@/lib/hooks/use-api-keys", () => ({
  useApiKeys: () => ({
    data: { keys: apiKeys.keys },
    isLoading: false,
    error: null,
  }),
  useCreateApiKey: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRevokeApiKey: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/app/(signed-in)/settings/WeeklyRecapSettings", () => ({
  WeeklyRecapSettings: () => <div>Weekly recap</div>,
}));
vi.mock("@/app/(signed-in)/settings/RegistrationInviteSettings", () => ({
  RegistrationInviteSettings: () => <div>Invite choices</div>,
}));

import { SettingsContent } from "@/app/(signed-in)/settings/SettingsContent";
import {
  SETTINGS_SECTIONS,
  settingsSectionFromSegments,
  visibleSettingsSections,
} from "@/app/(signed-in)/settings/sections";

const user = { id: "u1", name: "Ada", email: "a@x.io" };

beforeEach(() => {
  replace.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: false, json: async () => ({}) })),
  );
  window.location.hash = "";
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("settings groups", () => {
  it("has its groups, each with its own address", () => {
    expect(SETTINGS_SECTIONS.map((section) => section.label)).toEqual([
      "Account",
      "Sign-in and security",
      "Appearance",
      "Keyboard shortcuts",
      "Notifications",
      "AI assistant",
      "Import",
      "API keys",
      "Invites",
      "Your data",
    ]);
    expect(settingsSectionFromSegments(undefined)?.id).toBe("account");
    expect(settingsSectionFromSegments(["ai"])?.id).toBe("ai");
    expect(settingsSectionFromSegments(["shortcuts"])?.path).toBe(
      "/settings/shortcuts",
    );
    expect(settingsSectionFromSegments(["nope"])).toBeNull();
    expect(settingsSectionFromSegments(["ai", "x"])).toBeNull();
  });

  it("links every group from the menu and marks the open one", () => {
    render(<SettingsContent user={user} section="notifications" isOwner />);
    const nav = screen.getAllByRole("navigation", { name: "Settings" })[0];
    const links = Array.from(nav.querySelectorAll("a"));
    expect(links.map((link) => link.getAttribute("href"))).toEqual(
      SETTINGS_SECTIONS.map((section) => section.path),
    );
    expect(
      links.find((link) => link.getAttribute("aria-current") === "page")
        ?.textContent,
    ).toBe("Notifications");
  });

  it("shows Invites to the owner alone (IMP-153)", () => {
    expect(visibleSettingsSections(false).map((s) => s.id)).not.toContain(
      "invites",
    );
    expect(visibleSettingsSections(true).map((s) => s.id)).toContain("invites");

    render(<SettingsContent user={user} section="notifications" />);
    for (const nav of screen.getAllByRole("navigation", { name: "Settings" })) {
      const hrefs = Array.from(nav.querySelectorAll("a")).map((link) =>
        link.getAttribute("href"),
      );
      expect(hrefs).not.toContain("/settings/invites");
      expect(hrefs).toContain("/settings/data");
    }
    cleanup();

    render(<SettingsContent user={user} section="invites" />);
    expect(screen.queryByText("Invite choices")).toBeNull();
    cleanup();

    render(<SettingsContent user={user} section="invites" isOwner />);
    expect(
      screen.getByRole("heading", { level: 2, name: "Invites" }),
    ).toBeTruthy();
    expect(screen.getByText("Invite choices")).toBeTruthy();
  });

  it("shows only the open group, with its one-line intro", () => {
    render(<SettingsContent user={user} section="notifications" />);
    expect(
      screen.getByRole("heading", { level: 2, name: "Notifications" }),
    ).toBeTruthy();
    expect(screen.getByText(/weekly recap\./)).toBeTruthy();
    expect(screen.getByText("Weekly recap")).toBeTruthy();
    expect(screen.queryByLabelText("Full name")).toBeNull();
    expect(screen.queryByText("AI provider choices")).toBeNull();
  });

  it("names Notifications once, as the group heading (IMP-124)", () => {
    render(<SettingsContent user={user} section="notifications" />);
    expect(
      screen
        .getAllByRole("heading")
        .filter((heading) => heading.textContent?.trim() === "Notifications"),
    ).toHaveLength(1);
    expect(
      screen.getByRole("heading", { name: "What Memoria tells you about" }),
    ).toBeTruthy();
  });

  it("lists keyboard shortcuts in their own group, not under Appearance", () => {
    render(<SettingsContent user={user} section="shortcuts" />);
    expect(
      screen.getByRole("heading", { level: 2, name: "Keyboard shortcuts" }),
    ).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Shortcut list" })).toBeTruthy();
    expect(screen.getByText("Search all canvases")).toBeTruthy();
    cleanup();

    render(<SettingsContent user={user} section="appearance" />);
    expect(screen.queryByText("Shortcut list")).toBeNull();
    expect(screen.queryByText("Search all canvases")).toBeNull();
  });

  it("keeps sign out out of settings", () => {
    for (const section of SETTINGS_SECTIONS) {
      render(<SettingsContent user={user} section={section.id} />);
      expect(screen.queryByRole("button", { name: /sign out$/i })).toBeNull();
      cleanup();
    }
  });

  it("says why Save is greyed out until the name changes", () => {
    render(<SettingsContent user={user} section="account" />);
    const save = screen.getByRole("button", { name: "Save changes" });
    expect(save.hasAttribute("disabled")).toBe(true);
    expect(save.getAttribute("aria-describedby")).toBe("profile-save-reason");
    expect(screen.getByText("Change your name to save it.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Full name"), {
      target: { value: "Ada L" },
    });
    expect(screen.queryByText("Change your name to save it.")).toBeNull();
  });

  it("says why Change password is greyed out", () => {
    render(<SettingsContent user={user} section="security" />);
    expect(screen.getByText("Fill in both fields first.")).toBeTruthy();
  });

  it("shows API keys in Settings with one Create API key button (IMP-127)", () => {
    const phone = {
      serverAddress: "https://memoria.example",
      shortcutUrl: null,
    };
    const createButtons = () =>
      screen.getAllByRole("button", { name: "Create API key" });

    apiKeys.keys = [];
    const view = render(
      <SettingsContent user={user} section="api-keys" apiKeys={phone} />,
    );
    expect(
      screen.getByRole("heading", { level: 2, name: "API keys" }),
    ).toBeTruthy();
    // Settings shows the title; the keys page adds no second header.
    expect(screen.getAllByRole("heading", { name: "API keys" })).toHaveLength(
      1,
    );
    expect(screen.getByText("No API keys yet")).toBeTruthy();
    expect(createButtons()).toHaveLength(1);
    view.unmount();

    apiKeys.keys = [
      {
        id: "k1",
        name: "Extension",
        keyPreview: "mk_abcd…",
        createdAt: "2026-11-01T00:00:00.000Z",
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
      },
    ];
    render(<SettingsContent user={user} section="api-keys" apiKeys={phone} />);
    expect(screen.getByText("Extension")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Revoke" })).toBeTruthy();
    expect(createButtons()).toHaveLength(1);
  });

  it("no longer links to API keys from the AI group", () => {
    render(<SettingsContent user={user} section="ai" />);
    expect(screen.queryByText("Developer settings")).toBeNull();
    expect(screen.queryByRole("button", { name: "Manage keys" })).toBeNull();
  });

  it("sends old one-page anchors to their new group", () => {
    window.location.hash = "#agent-console";
    render(<SettingsContent user={user} section="account" />);
    expect(replace).toHaveBeenCalledWith("/settings/ai#agent-console");
  });
});
