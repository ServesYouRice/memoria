import { expect, test, type Locator } from "@playwright/test";
import { createCanvas, registerAndVerify, uniqueEmail } from "./helpers";

/**
 * IMP-078: on a phone the canvas top bar shows back, a shortened title,
 * share and one "More" menu; nothing overlaps or is clipped, and every tap
 * target is at least 44x44px.
 */

type Box = { x: number; y: number; width: number; height: number };

function overlaps(a: Box, b: Box) {
  return (
    a.x < b.x + b.width - 0.5 &&
    b.x < a.x + a.width - 0.5 &&
    a.y < b.y + b.height - 0.5 &&
    b.y < a.y + a.height - 0.5
  );
}

async function boxOf(locator: Locator): Promise<Box> {
  const box = await locator.boundingBox();
  if (!box) throw new Error("control is not rendered");
  return box;
}

for (const viewport of [
  { width: 390, height: 844 },
  { width: 360, height: 740 },
]) {
  test(`canvas top bar fits at ${viewport.width}px`, async ({ page }) => {
    await registerAndVerify(page, uniqueEmail("mobile-toolbar"));
    const canvas = await createCanvas(
      page,
      "A rather long canvas name that must shorten on a phone",
    );

    await page.setViewportSize(viewport);
    await page.goto(`/canvas/${canvas.id}`);

    const bar = page.locator("header").first();
    const controls = {
      back: bar.getByRole("button", { name: "Back to dashboard" }),
      title: bar.getByRole("heading", { level: 1 }),
      share: bar.getByRole("button", { name: "Share canvas" }),
      more: bar.getByRole("button", { name: "More canvas options" }),
    };
    for (const control of Object.values(controls)) {
      await expect(control).toBeVisible();
    }

    const boxes = Object.fromEntries(
      await Promise.all(
        Object.entries(controls).map(
          async ([name, control]) => [name, await boxOf(control)] as const,
        ),
      ),
    );
    const names = Object.keys(boxes);
    for (let i = 0; i < names.length; i++) {
      const box = boxes[names[i]!]!;
      expect(box.x, `${names[i]} starts on screen`).toBeGreaterThanOrEqual(0);
      expect(
        box.x + box.width,
        `${names[i]} ends on screen`,
      ).toBeLessThanOrEqual(viewport.width);
      for (let j = i + 1; j < names.length; j++) {
        expect(
          overlaps(box, boxes[names[j]!]!),
          `${names[i]} overlaps ${names[j]}`,
        ).toBe(false);
      }
    }
    for (const name of ["back", "share", "more"]) {
      expect(boxes[name]!.width).toBeGreaterThanOrEqual(44);
      expect(boxes[name]!.height).toBeGreaterThanOrEqual(44);
    }

    const scrollsSideways = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    expect(scrollsSideways).toBe(false);

    await controls.more.click();
    const menu = page.getByRole("menu", { name: "More canvas options" });
    for (const label of [
      "Rename canvas",
      "Zoom in",
      "Saved versions",
      "Export canvas",
    ]) {
      await expect(menu.getByRole("menuitem", { name: label })).toBeVisible();
    }
  });
}

/**
 * IMP-166: from phone to laptop widths every add-bar tool is on screen and
 * its centre reaches the tool, not the view controls beside it, in both
 * themes and after the window is resized.
 */
const BAR_WIDTHS = [320, 390, 768, 820, 912, 1024, 1100, 1152, 1200, 1280];

for (const colorScheme of ["light", "dark"] as const) {
  test(`canvas tools stay reachable from 320 to 1280px (${colorScheme})`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme });
    await registerAndVerify(page, uniqueEmail("tablet-toolbar"));
    const canvas = await createCanvas(page, "Tablet toolbar");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/canvas/${canvas.id}`);
    const bar = page.getByRole("toolbar", { name: "Add to canvas" });
    await expect(bar).toBeVisible({ timeout: 30_000 });

    for (const width of BAR_WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      // Move the pointer off the bar so a tooltip from the last click does
      // not count as covering a tool.
      await page.mouse.move(0, 400);
      await expect(bar).toBeVisible();
      // Let the compact switch and the view controls settle.
      await expect
        .poll(
          async () => {
            const result = await bar.evaluate((toolbar) => {
              const toolbarBox = toolbar.getBoundingClientRect();
              const blocked: string[] = [];
              for (const button of toolbar.querySelectorAll("button")) {
                const box = button.getBoundingClientRect();
                const hit = document.elementFromPoint(
                  box.x + box.width / 2,
                  box.y + box.height / 2,
                );
                if (
                  !hit ||
                  !button.contains(hit) ||
                  box.left < toolbarBox.left - 0.5 ||
                  box.right > toolbarBox.right + 0.5 ||
                  box.left < 0 ||
                  box.right > window.innerWidth
                ) {
                  blocked.push(button.getAttribute("aria-label") ?? "?");
                }
              }
              return blocked;
            });
            return result;
          },
          { message: `tools covered or clipped at ${width}px` },
        )
        .toEqual([]);

      const scrollsSideways = await page.evaluate(
        () =>
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
      );
      expect(scrollsSideways, `page scrolls sideways at ${width}px`).toBe(
        false,
      );

      // A click on the last tool reaches it: Draw is inline or under More. Right
      // after a resize the bar may still switch between the two, so look again
      // when the button that was there is gone.
      const draw = bar.getByRole("button", { name: "Draw" });
      const more = bar.getByRole("button", { name: "More tools" });
      await expect(async () => {
        if (await draw.count()) {
          await draw.click({ timeout: 2_000 });
          await expect(draw).toHaveAttribute("aria-pressed", "true");
        } else {
          await more.click({ timeout: 2_000 });
          await page
            .getByRole("menu", { name: "More tools" })
            .getByRole("menuitem", { name: "Draw" })
            .click({ timeout: 2_000 });
          await expect(more).toHaveAttribute("aria-pressed", "true");
        }
      }).toPass({ timeout: 20_000 });
      await bar.getByRole("button", { name: "Select" }).click();
      await expect(bar.getByRole("button", { name: "Select" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    }
  });
}
