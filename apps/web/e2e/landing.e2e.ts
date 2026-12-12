import { expect, expectAccessible, test } from "./fixtures.ts";

test.beforeEach(async ({ page }) => {
  // The landing page is what signed-out visitors see.
  await page.context().clearCookies();
});

test("the landing page and its sign-in dialog are accessible", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expectAccessible(page);

  await page.getByRole("banner").getByRole("button", { name: "Start free" }).click();
  const dialog = page.getByRole("dialog", { name: "Sign in with Magic Link" });
  await expect(dialog).toBeVisible();
  await expectAccessible(page);
});
