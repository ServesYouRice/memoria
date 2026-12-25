import { expect, test } from "@playwright/test";
import { createCanvas, registerAndVerify, uniqueEmail } from "./helpers";

/** IMP-139: on a phone every tool is reachable and tap targets are 44px. */
for (const viewport of [
  { width: 390, height: 844 },
  { width: 320, height: 640 },
]) {
  test.describe(`phone ${viewport.width}px`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });

    test("canvas toolbar, tap sizes and no sideways scroll", async ({
      page,
    }) => {
      await registerAndVerify(page, uniqueEmail("phone-reach"));
      const canvas = await createCanvas(page, "Phone reach");
      await page.goto(`/canvas/${canvas.id}`);

      const toolbar = page.getByRole("toolbar", { name: "Add to canvas" });
      const more = toolbar.getByRole("button", { name: "More tools" });
      await expect(more).toBeVisible();
      const sizes = await toolbar.evaluate((el) => ({
        scroll: el.scrollWidth,
        client: el.clientWidth,
      }));
      expect(sizes.scroll).toBe(sizes.client);

      await more.click();
      await page.getByRole("menuitem", { name: "Draw" }).click();
      await expect(more).toHaveAttribute("aria-pressed", "true");

      const buttons = page.locator("header").first().getByRole("button");
      const count = await buttons.count();
      for (let i = 0; i < count; i++) {
        const box = await buttons.nth(i).boundingBox();
        if (!box) continue;
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(44);
      }

      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth >
            document.documentElement.clientWidth,
        ),
      ).toBe(false);
    });

    // IMP-177: quick capture, a recent canvas and New canvas are on the
    // first screen; Select and Import stay one tap away.
    test("dashboard keeps a recent canvas within reach", async ({ page }) => {
      await registerAndVerify(page, uniqueEmail("phone-dashboard"));
      const workspace = await page.request.post("/api/v1/workspaces", {
        data: { name: "Trips" },
      });
      expect(workspace.ok()).toBe(true);
      await createCanvas(page, "Lisbon weekend");
      await page.goto("/dashboard");

      const firstCard = page.getByRole("link", { name: /^Lisbon weekend/ });
      await expect(firstCard).toBeVisible();
      const card = await firstCard.boundingBox();
      expect(card, "first canvas card is rendered").not.toBeNull();
      expect(
        card!.y,
        "first canvas starts on the first screen",
        // It started near 600px before IMP-177; keep a card in view.
      ).toBeLessThanOrEqual(Math.min(520, viewport.height - 120));
      await expect(
        page.getByRole("button", { name: "New canvas" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: /Save a link/ }),
      ).toBeVisible();

      await page.getByRole("button", { name: "More actions" }).click();
      const menu = page.getByRole("menu", { name: "More actions" });
      await expect(
        menu.getByRole("menuitem", { name: "Select canvases" }),
      ).toBeVisible();
      await menu.getByRole("menuitem", { name: "Import" }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await page.keyboard.press("Escape");
    });
  });
}
