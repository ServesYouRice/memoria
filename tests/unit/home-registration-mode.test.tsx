// @vitest-environment happy-dom
/**
 * IMP-176: the home page offers a sign-up only where people can sign up,
 * and describes AI allowances and agent writes as Settings and OAuth do.
 */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  mode: "open" as "open" | "invite" | "closed",
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/env", () => ({
  env: {
    get REGISTRATION_MODE() {
      return state.mode;
    },
  },
}));
vi.mock("@/components/LandingInteractiveHero", () => ({
  LandingInteractiveHero: () => null,
}));
vi.mock("@/components/ThemeToggle", () => ({ ThemeToggle: () => null }));

import Home from "@/app/page";

afterEach(cleanup);

async function renderHome(mode: typeof state.mode) {
  state.mode = mode;
  render(await Home());
}

const hrefs = (name: string) =>
  screen
    .queryAllByRole("link", { name })
    .map((link) => link.getAttribute("href"));

describe("home page and registration mode (IMP-176)", () => {
  it("offers account creation on an open server", async () => {
    await renderHome("open");
    expect(hrefs("Create account")).toEqual([
      "/auth/register",
      "/auth/register",
    ]);
  });

  it("leads with sign in and explains invitations on an invite-only server", async () => {
    await renderHome("invite");
    expect(hrefs("Create account")).toEqual([]);
    expect(hrefs("Sign in")).toContain("/auth/login");
    expect(
      screen.getByText(
        "New accounts need an invitation. Open the link in your invitation email.",
      ),
    ).toBeTruthy();
  });

  it("offers only sign in on a closed server", async () => {
    await renderHome("closed");
    expect(hrefs("Create account")).toEqual([]);
    expect(screen.queryByText(/invitation/i)).toBeNull();
    expect(
      screen.getByText("This server is not taking new accounts."),
    ).toBeTruthy();
  });

  it("names the operator's AI allowance and optional direct writes", async () => {
    await renderHome("open");
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(
      /counts no AI quota|nothing moves until you approve/i,
    );
    expect(text).toContain("daily allowance");
    expect(text).toContain("add and rearrange items directly");
  });
});
