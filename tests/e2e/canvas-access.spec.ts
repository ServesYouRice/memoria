import { expect, test, type Page } from "@playwright/test";
import {
  capturedLink,
  createCanvas,
  registerAndVerify,
  uniqueEmail,
  waitForCapturedMessage,
} from "./helpers";

/** What the dashboard card of a canvas says about who can see it. */
function cardAccess(page: Page, name: string) {
  return page
    .getByRole("link")
    .filter({ hasText: name })
    .getByTestId("canvas-access");
}

/** What the header of the open canvas says about it. */
function headerAccess(page: Page) {
  return page.locator("header").getByTestId("canvas-access");
}

/** IMP-181: cards and the canvas header say who can see a canvas. */
test("cards follow a canvas from private to shared, public and back", async ({
  page,
  browser,
  baseURL,
}) => {
  const guestEmail = uniqueEmail("access-guest");
  await registerAndVerify(page, uniqueEmail("access-owner"));
  const guestContext = await browser.newContext({ baseURL });
  const guest = await guestContext.newPage();
  await registerAndVerify(guest, guestEmail);

  const canvas = await createCanvas(page, "Access Canvas");
  await page.goto("/dashboard");
  await expect(cardAccess(page, canvas.name)).toHaveText("Private");

  // The share window says what a role can see before anyone is invited.
  await page.goto(`/canvas/${canvas.id}`);
  await expect(headerAccess(page)).toHaveText("Private");
  await page.getByRole("button", { name: "Share canvas" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(
    "see its earlier versions, including items you have removed since",
  );
  await expect(dialog).toContainText(
    "Public links are view-only and do not show earlier versions",
  );

  const invited = await page.request.post(
    `/api/v1/canvases/${canvas.id}/share`,
    { data: { email: guestEmail, role: "VIEW" } },
  );
  expect(invited.status()).toBe(202);
  await page.goto("/dashboard");
  await expect(cardAccess(page, canvas.name)).toHaveText("1 invited");

  const message = await waitForCapturedMessage(
    page.request,
    guestEmail,
    "invited you to a Memoria canvas",
  );
  const link = new URL(capturedLink(message, "/share-invitations/"));
  const accepted = await guest.request.post(
    `/api/v1${link.pathname}${link.search}`,
    { data: { action: "accept" } },
  );
  expect(accepted.status()).toBe(200);
  await page.reload();
  await expect(cardAccess(page, canvas.name)).toHaveText("Shared with 1");

  // Only the owner is told who else can see it.
  await guest.goto("/dashboard");
  await expect(cardAccess(guest, canvas.name)).toHaveCount(0);

  const published = await page.request.post(
    `/api/v1/canvases/${canvas.id}/public`,
  );
  expect(published.ok()).toBe(true);
  await page.reload();
  await expect(cardAccess(page, canvas.name)).toContainText("Public link");
  await expect(cardAccess(page, canvas.name)).toContainText("Shared with 1");
  await page.goto(`/canvas/${canvas.id}`);
  await expect(headerAccess(page)).toContainText("Public link");
  await expect(headerAccess(page)).toContainText("Shared with 1");
  await page.goto("/dashboard");

  const closed = await page.request.delete(
    `/api/v1/canvases/${canvas.id}/public`,
  );
  expect(closed.ok()).toBe(true);
  await page.reload();
  await expect(cardAccess(page, canvas.name)).toHaveText("Shared with 1");
  await page.goto(`/canvas/${canvas.id}`);
  await expect(headerAccess(page)).toHaveText("Shared with 1");

  // The last guest goes: private again, on the card and in the header.
  const { shares } = await (
    await page.request.get(`/api/v1/canvases/${canvas.id}/share`)
  ).json();
  expect(shares).toHaveLength(1);
  const revoked = await page.request.delete(
    `/api/v1/canvases/${canvas.id}/share/${shares[0].id}`,
  );
  expect(revoked.ok()).toBe(true);
  await page.reload();
  await expect(headerAccess(page)).toHaveText("Private");
  await page.goto("/dashboard");
  await expect(cardAccess(page, canvas.name)).toHaveText("Private");
  await guestContext.close();
});
