import { expect, test, type Page } from "@playwright/test";
import {
  createCanvas,
  hydrated,
  registerAndVerify,
  uniqueEmail,
} from "./helpers";

/**
 * IMP-159: between signed-in pages the top bar stays mounted, the placeholder
 * has the shape of the page that follows, and focus and the announcement move
 * on with it. The browser blocks no <style> element, so pop-up messages keep
 * their look in a production build.
 */

interface Probe {
  blocked: string[];
  bar?: Element | null;
  mostPasswordFields: number;
}
type Probed = Window & { probe: Probe };

/** Collects the styles the browser blocks, and how often a field is there at once. */
async function installProbe(page: Page) {
  await page.addInitScript(() => {
    const probe: Probe = { blocked: [], mostPasswordFields: 0 };
    (window as unknown as Probed).probe = probe;
    document.addEventListener("securitypolicyviolation", (event) => {
      if (event.effectiveDirective.startsWith("style-src")) {
        probe.blocked.push(`${event.blockedURI} from ${event.sourceFile}`);
      }
    });
    new MutationObserver(() => {
      probe.mostPasswordFields = Math.max(
        probe.mostPasswordFields,
        document.querySelectorAll('input[autocomplete="current-password"]')
          .length,
      );
    }).observe(document, { childList: true, subtree: true });
  });
}

const blocked = (page: Page) =>
  page.evaluate(() => (window as unknown as Probed).probe.blocked);

/** What a screen reader was last told about the page (Next.js's announcer). */
const announced = (page: Page) =>
  page.evaluate(
    () =>
      document.querySelector("next-route-announcer")?.shadowRoot?.textContent ??
      "",
  );

const PAGES = [
  {
    link: "Workspaces",
    heading: "Workspaces",
    title: "Workspaces",
    path: "/workspaces",
  },
  {
    link: "Shared with me",
    heading: "Shared with me",
    title: "Shared with me",
    path: "/shared",
  },
  { link: "Trash", heading: "Trash", title: "Trash", path: "/trash" },
  {
    link: "Notifications",
    heading: "Notifications",
    title: "Notifications",
    path: "/notifications",
  },
  { link: "Search", heading: "Search", title: "Search", path: "/search" },
  {
    link: "Reminders",
    heading: "Reminders",
    title: "Reminders",
    path: "/reminders",
  },
  {
    link: "Weekly recap",
    heading: "Weekly recap",
    title: "Weekly recap",
    path: "/recap",
  },
  {
    link: "Settings",
    heading: "Settings",
    title: "Account · Settings",
    path: "/settings",
  },
  {
    link: "Canvases",
    heading: "My canvases",
    title: "Dashboard",
    path: "/dashboard",
  },
];

/**
 * Follows a link of the shell with the keyboard only, once `ready` says that the
 * placeholder of its page is there.
 */
async function follow(
  page: Page,
  link: string,
  phone: boolean,
  ready: () => Promise<void>,
) {
  const bar = page.getByRole("banner");
  if (link === "Search") {
    await ready();
    await page.keyboard.press("Control+k");
    return;
  }
  if (phone) {
    await bar.getByRole("button", { name: "Open navigation menu" }).focus();
    await page.keyboard.press("Enter");
    await page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("link", { name: link, exact: true })
      .focus();
  } else if (["Reminders", "Weekly recap", "Settings"].includes(link)) {
    await bar.getByRole("button", { name: "Account menu" }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("menuitem", { name: link }).focus();
  } else {
    await bar.getByRole("link", { name: link, exact: true }).focus();
  }
  await ready();
  await page.keyboard.press("Enter");
}

test.describe("between signed-in pages", () => {
  // The service worker passes page requests on untouched, but once it controls
  // the page Playwright can no longer hold them back, or see all of them.
  test.use({ serviceWorkers: "block" });

  for (const { name, viewport, colorScheme } of [
    {
      name: "desktop",
      viewport: { width: 1280, height: 800 },
      colorScheme: "light",
    },
    {
      name: "phone",
      viewport: { width: 390, height: 844 },
      colorScheme: "dark",
    },
  ] as const) {
    test(`the top bar stays while pages change (${name})`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme });
      await installProbe(page);
      await registerAndVerify(page, uniqueEmail(`page-changes-${name}`));
      const prefetched = new Set<string>();
      page.on("requestfinished", (request) => {
        const headers = request.headers();
        if (
          headers["next-router-prefetch"] &&
          !headers["next-router-segment-prefetch"]
        ) {
          prefetched.add(new URL(request.url()).pathname);
        }
      });

      // Hold each page back, so that its placeholder is there to look at.
      // Prefetches, which bring the placeholders, go through.
      let release = () => {};
      let released = Promise.resolve();
      await page.route(
        (url) => url.searchParams.has("_rsc"),
        async (route) => {
          if (!route.request().headers()["next-router-prefetch"]) {
            await released;
          }
          await route.continue();
        },
      );

      await page.goto("/dashboard");
      await hydrated(
        page.getByRole("banner").getByRole("button", { name: "Account menu" }),
      );
      await page.evaluate(() => {
        const { probe } = window as unknown as Probed;
        probe.bar = document.querySelector("header");
      });

      for (const target of PAGES) {
        const placeholder = page.getByTestId("route-loading");
        released = new Promise<void>((resolve) => (release = resolve));
        await follow(page, target.link, name === "phone", () =>
          expect
            .poll(() => prefetched.has(target.path), {
              message: `${target.link} is prefetched`,
            })
            .toBe(true),
        );

        await expect(placeholder, `${target.link} placeholder`).toBeVisible();
        await expect(
          placeholder.getByRole("heading", { level: 1, name: target.heading }),
        ).toBeVisible();
        await expect(page.getByRole("banner")).toBeVisible();
        const waiting = await page
          .getByRole("heading", { level: 1 })
          .boundingBox();

        release();
        await expect(placeholder).toHaveCount(0);
        const heading = page.getByRole("heading", {
          level: 1,
          name: target.heading,
        });
        await expect(heading).toBeVisible();
        await expect(page).toHaveURL(new RegExp(`${target.path}$`));

        // The title does not move when the page takes the placeholder's place.
        const shown = await heading.boundingBox();
        expect(shown!.x, `${target.link} title x`).toBeCloseTo(waiting!.x, 0);
        expect(shown!.y, `${target.link} title y`).toBeCloseTo(waiting!.y, 0);

        expect(
          await page.evaluate(() => {
            const { probe } = window as unknown as Probed;
            return probe.bar === document.querySelector("header");
          }),
          `${target.link} keeps the top bar`,
        ).toBe(true);

        // Keyboard and screen reader go on in the new page.
        if (target.link === "Search") {
          await expect(
            page.getByPlaceholder(/Search your canvases/),
          ).toBeFocused();
        } else {
          await expect(page.getByRole("main")).toBeFocused();
        }
        await expect.poll(() => announced(page)).toContain(target.title);
      }
      expect(await blocked(page)).toEqual([]);
    });
  }
});

test("pop-up messages are styled and no style element is blocked", async ({
  page,
}) => {
  await installProbe(page);
  await registerAndVerify(page, uniqueEmail("page-messages"));
  await page.goto("/workspaces");
  const add = await hydrated(
    page.getByRole("button", { name: "New workspace" }),
  );
  await add.click();
  await page.getByLabel("Workspace name").fill("Styled messages");
  await page.getByRole("button", { name: "Create", exact: true }).click();

  const message = page.locator("[data-sonner-toast]", {
    hasText: "Workspace created",
  });
  await expect(message).toBeVisible();
  const look = await message.evaluate((element) => {
    const toaster = element.closest("[data-sonner-toaster]")!;
    return {
      position: getComputedStyle(toaster).position,
      background: getComputedStyle(element).backgroundColor,
      padding: getComputedStyle(element).padding,
    };
  });
  expect(look).toEqual({
    position: "fixed",
    background: expect.not.stringMatching(/transparent|, 0\)$/),
    padding: "16px",
  });
  expect(await blocked(page)).toEqual([]);

  // The note editor brings a style sheet of its own.
  const canvas = await createCanvas(page, "Styled notes");
  await page.goto(`/canvas/${canvas.id}`);
  const bar = page.getByRole("toolbar", { name: "Add to canvas" });
  await bar.getByRole("button", { name: "Note" }).click({ timeout: 30_000 });
  const editor = page.locator(".ProseMirror").first();
  await expect(editor).toBeVisible();
  await expect(editor).toHaveCSS("white-space-collapse", "break-spaces");
  expect(await blocked(page)).toEqual([]);
});

test("settings never hold two copies of their fields", async ({ page }) => {
  await registerAndVerify(page, uniqueEmail("settings-copies"));
  await installProbe(page);
  for (let visit = 0; visit < 5; visit++) {
    await page.goto("/settings/security");
    const fields = page.locator('input[autocomplete="current-password"]');
    await hydrated(fields.first());
    await page.waitForLoadState("networkidle");
    const settled = await fields.count();
    expect(settled).toBeGreaterThan(0);
    expect(
      await page.evaluate(
        () => (window as unknown as Probed).probe.mostPasswordFields,
      ),
    ).toBe(settled);
  }
});
