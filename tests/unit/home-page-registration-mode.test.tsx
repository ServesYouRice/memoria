// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  env: { REGISTRATION_MODE: "open" as "open" | "invite" | "closed" },
}));

vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/components/ThemeToggle", () => ({ ThemeToggle: () => null }));
vi.mock("@/components/LandingInteractiveHero", () => ({
  LandingInteractiveHero: () => null,
}));

import Home from "@/app/page";

afterEach(cleanup);

async function renderHome(mode: "open" | "invite" | "closed") {
  mocks.env.REGISTRATION_MODE = mode;
  render(await Home());
}

describe("home page by sign-up mode", () => {
  it("offers an account where anyone may sign up", async () => {
    await renderHome("open");
    const actions = screen.getAllByRole("link", { name: "Create account" });
    expect(actions.map((link) => link.getAttribute("href"))).toEqual([
      "/auth/register",
      "/auth/register",
    ]);
  });

  it.each([
    ["invite", /Accounts are by invitation/],
    ["closed", /takes no new accounts/],
  ] as const)("leads to signing in when sign-up is %s", async (mode, note) => {
    await renderHome(mode);
    expect(screen.queryByText("Create account")).toBeNull();
    expect(document.querySelector('a[href="/auth/register"]')).toBeNull();
    // The top bar, the first button and the closing button.
    expect(screen.getAllByRole("link", { name: "Sign in" })).toHaveLength(3);
    expect(screen.getByText(note)).toBeTruthy();
  });

  it("does not promise what a setting can change", async () => {
    await renderHome("open");
    const text = document.body.textContent;
    expect(text).not.toMatch(/no AI quota|nothing moves until you approve/);
    expect(text).toContain("unless you let one edit without asking");
  });
});
