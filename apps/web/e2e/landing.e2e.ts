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
  const dialog = page.getByRole("dialog", { name: "Sign in to Easier" });
  await expect(dialog).toBeVisible();
  await expectAccessible(page);
});

test("the sign-in dialog offers Google first when the API does", async ({ page }) => {
  await page.route("**/v1/auth/providers", (route) => route.fulfill({ json: { google: true, email: true } }));
  await page.goto("/");
  await page.getByRole("banner").getByRole("button", { name: "Start free" }).click();
  const dialog = page.getByRole("dialog", { name: "Sign in to Easier" });
  const google = dialog.getByRole("button", { name: "Continue with Google" });
  await expect(google).toBeVisible();
  // A top-level form post to the API, which sends the browser on to Google.
  await expect(google.locator("xpath=ancestor::form")).toHaveAttribute("action", /\/auth\/google\/start$/);
  await expect(google.locator("xpath=ancestor::form")).toHaveAttribute("method", "post");
  await expect(dialog.getByRole("textbox", { name: "Email" })).toBeVisible();
  await expectAccessible(page);
});
