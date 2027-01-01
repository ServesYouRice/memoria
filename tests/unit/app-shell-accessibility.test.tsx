// @vitest-environment happy-dom

import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const navigationMocks = vi.hoisted(() => ({
  push: vi.fn(),
  unread: 3,
  signedIn: true,
  pending: false,
  pathname: "/dashboard",
}));

vi.mock("next/link", () => ({
  default: React.forwardRef<HTMLAnchorElement, React.ComponentProps<"a">>(
    function Link({ children, href, ...props }, ref) {
      return (
        <a ref={ref} href={href} {...props}>
          {children}
        </a>
      );
    },
  ),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => navigationMocks.pathname,
  useRouter: () => ({ push: navigationMocks.push, prefetch: vi.fn() }),
}));

vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: navigationMocks.signedIn
      ? { user: { name: "Ada", email: "ada@example.com", image: null } }
      : null,
    isPending: navigationMocks.pending,
  }),
  signOutAndRedirect: vi.fn(),
}));

vi.mock("@/lib/hooks/use-notifications", () => ({
  useUnreadNotifications: () => ({ data: navigationMocks.unread }),
}));

vi.mock("@/components/ThemeToggle", () => ({
  ThemeToggle: () => <button type="button">Toggle theme</button>,
}));

import { AppShell } from "@/components/layout/AppShell";
import { PublicInfoPage } from "@/components/layout/PublicInfoPage";
import { SiteFrame } from "@/components/layout/SiteFrame";

afterEach(() => {
  cleanup();
  navigationMocks.push.mockReset();
  navigationMocks.unread = 3;
  navigationMocks.signedIn = true;
  navigationMocks.pending = false;
  navigationMocks.pathname = "/dashboard";
});

describe("authenticated application shell", () => {
  it("exposes skip navigation, current-page state, and notification count", () => {
    render(
      <AppShell>
        <h1>Dashboard content</h1>
      </AppShell>,
    );

    const skipLink = screen.getByRole("link", {
      name: "Skip to main content",
    });
    expect(skipLink.getAttribute("href")).toBe("#main-content");
    expect(screen.getByRole("main").id).toBe("main-content");

    const primary = screen.getByRole("navigation", {
      name: "Primary navigation",
    });
    expect(
      within(primary)
        .getByRole("link", { name: "Canvases" })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(
      screen.getByRole("link", { name: "Notifications, 3 unread" }),
    ).toBeTruthy();
  });

  it("reaches every signed-in page from the top bar, account menu and drawer", () => {
    render(
      <AppShell>
        <h1>Dashboard content</h1>
      </AppShell>,
    );

    const primary = screen.getByRole("navigation", {
      name: "Primary navigation",
    });
    expect(
      within(primary)
        .getAllByRole("link")
        .map((link) => link.getAttribute("aria-label") ?? link.textContent),
    ).toEqual(["Canvases", "Inbox", "Shared with me", "Workspaces", "Trash"]);

    fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
    const menuItems = screen
      .getAllByRole("menuitem")
      .map((item) => [item.textContent, item.getAttribute("href")]);
    expect(menuItems).toEqual([
      ["Settings", "/settings"],
      ["Reminders", "/reminders"],
      ["Weekly recap", "/recap"],
      ["Help", "/help"],
      ["Sign out", null],
    ]);
  });

  it("lists the same places in the phone drawer", () => {
    const { container } = render(
      <AppShell>
        <h1>Dashboard content</h1>
      </AppShell>,
    );

    // Hidden by CSS at the test window's desktop width, so query it directly.
    fireEvent.click(
      container.querySelector('[aria-label="Open navigation menu"]')!,
    );
    const drawer = screen.getByRole("navigation", { name: "Main navigation" });
    expect(
      within(drawer)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual([
      "Canvases",
      "Inbox",
      "Shared with me",
      "Workspaces",
      "Trash",
      "Notifications",
      "Reminders",
      "Weekly recap",
      "Settings",
      "Help",
    ]);
  });

  it("renders no badge when nothing is unread", () => {
    navigationMocks.unread = 0;
    const { container } = render(
      <AppShell>
        <h1>Dashboard content</h1>
      </AppShell>,
    );

    const bell = screen.getByRole("link", { name: "Notifications" });
    expect(bell.querySelector(".MuiBadge-badge")).toBeNull();
    expect(container.textContent).not.toMatch(/\b0\b/);
  });

  it("caps a large unread count at 99+", () => {
    navigationMocks.unread = 150;
    render(
      <AppShell>
        <h1>Dashboard content</h1>
      </AppShell>,
    );

    const bell = screen.getByRole("link", {
      name: "Notifications, 150 unread",
    });
    expect(bell.querySelector(".MuiBadge-badge")?.textContent).toBe("99+");
  });

  it("keeps the shared outer width and narrows only an inner column", () => {
    render(
      <AppShell readingWidth="md">
        <h1>Settings</h1>
      </AppShell>,
    );

    const main = screen.getByRole("main");
    expect(main.className).toContain("MuiContainer-maxWidthLg");
    const column = within(main).getByTestId("reading-column");
    expect(
      within(column).getByRole("heading", { name: "Settings" }),
    ).toBeTruthy();
  });
});

describe("focus after a page change", () => {
  const shell = (page: React.ReactNode) => <AppShell>{page}</AppShell>;

  it("moves from the pressed link to the new page and keeps the bar", () => {
    const { rerender } = render(shell(<h1>Canvases</h1>));
    expect(document.activeElement).toBe(document.body);
    const bar = screen.getByRole("banner");
    const link = within(
      screen.getByRole("navigation", { name: "Primary navigation" }),
    ).getByRole("link", { name: "Trash" });
    link.focus();

    navigationMocks.pathname = "/trash";
    rerender(shell(<h1>Trash</h1>));

    expect(document.activeElement).toBe(screen.getByRole("main"));
    expect(screen.getByRole("banner")).toBe(bar);
    expect(link.isConnected).toBe(true);
  });

  it("leaves the focus alone in a field of the new page or on the same page", () => {
    const { rerender } = render(shell(<h1>Canvases</h1>));
    const menu = screen.getByRole("button", { name: "Account menu" });
    menu.focus();
    rerender(shell(<h1>Canvases, loaded</h1>));
    expect(document.activeElement).toBe(menu);

    navigationMocks.pathname = "/search";
    rerender(shell(<input autoFocus aria-label="Search field" />));
    expect(document.activeElement).toBe(screen.getByLabelText("Search field"));
  });
});

describe("the frame around every page", () => {
  const help = (
    <PublicInfoPage title="Help" description="Guidance">
      <p>Body</p>
    </PublicInfoPage>
  );

  it("keeps one top bar on the way to Help and back for signed-in people", () => {
    const { rerender } = render(
      <SiteFrame>
        <h1>Canvases</h1>
      </SiteFrame>,
    );
    const bar = screen.getByRole("banner");

    for (const pathname of ["/help", "/status", "/privacy", "/terms"]) {
      navigationMocks.pathname = pathname;
      rerender(<SiteFrame>{help}</SiteFrame>);
      expect(screen.getByRole("banner"), pathname).toBe(bar);
    }
    expect(
      screen.getByRole("navigation", { name: "Primary navigation" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", { level: 1, name: "Help" }),
    ).toBeTruthy();
    expect(screen.getAllByRole("main")).toHaveLength(1);

    navigationMocks.pathname = "/dashboard";
    rerender(
      <SiteFrame>
        <h1>Canvases</h1>
      </SiteFrame>,
    );
    expect(screen.getByRole("banner")).toBe(bar);
  });

  it("shows visitors the logo and Sign in, without requiring a session", () => {
    navigationMocks.signedIn = false;
    navigationMocks.pathname = "/help";
    render(<SiteFrame>{help}</SiteFrame>);

    expect(
      screen.queryByRole("navigation", { name: "Primary navigation" }),
    ).toBeNull();
    expect(
      screen.getByRole("link", { name: "Sign in" }).getAttribute("href"),
    ).toBe("/auth/login");
    expect(screen.getByRole("main").textContent).toContain("Body");
  });

  it("does not offer Sign in while it is unknown who is there", () => {
    navigationMocks.signedIn = false;
    navigationMocks.pending = true;
    navigationMocks.pathname = "/help";
    render(<SiteFrame>{help}</SiteFrame>);
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
    expect(screen.getByRole("main").textContent).toContain("Body");
  });
});

describe("top bar search (IMP-083)", () => {
  it("shows a search field with its shortcut that opens search", () => {
    render(
      <AppShell>
        <h1>Dashboard content</h1>
      </AppShell>,
    );
    const field = document.querySelector<HTMLElement>(
      '[aria-keyshortcuts="Control+K Meta+K"]',
    )!;
    expect(field.getAttribute("aria-label")).toBe("Search");
    expect(field.textContent).toMatch(/Search…/);
    expect(field.textContent).toMatch(/(Ctrl|⌘) K/);
    fireEvent.click(field);
    expect(navigationMocks.push).toHaveBeenCalledWith("/search");
  });

  it("opens search on Ctrl+K unless the page already handled it", () => {
    render(
      <AppShell>
        <h1>Dashboard content</h1>
      </AppShell>,
    );
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(navigationMocks.push).toHaveBeenCalledWith("/search");

    navigationMocks.push.mockReset();
    const handled = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      cancelable: true,
    });
    handled.preventDefault();
    window.dispatchEvent(handled);
    expect(navigationMocks.push).not.toHaveBeenCalled();
  });
});
