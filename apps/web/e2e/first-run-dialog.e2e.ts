import type { Page } from "@playwright/test";
import { expect, expectAccessible, test, uniqueSlug } from "./fixtures.ts";

/**
 * Issue #45: with the first-run checklist on My apps, closing the New app dialog after a refused deploy left the
 * dashboard aria-hidden. However the deploy is refused and however the dialog is closed, the page must be reachable.
 */
const REFUSALS: readonly { readonly what: string; readonly refuse: (page: Page) => Promise<unknown>; readonly shows: string }[] = [
  {
    // The app is created, then its release refused: My apps goes from none to one while the dialog is open.
    what: "its release is refused",
    refuse: (page) =>
      page.route("**/v1/apps/*/deploy", (route) =>
        route.request().method() === "POST"
          ? route.fulfill({ status: 422, json: { error: "invalid_manifest", message: "easier.toml: unknown key \"bogus\"" } })
          : route.fallback(),
      ),
    shows: 'easier.toml: unknown key "bogus"',
  },
  {
    // Someone else has the name: nothing is created.
    what: "the name is taken",
    refuse: (page) =>
      page.route("**/v1/apps", (route) =>
        route.request().method() === "POST"
          ? route.fulfill({ status: 403, json: { error: "app_slug_taken_or_forbidden" } })
          : route.fallback(),
      ),
    shows: "That name is taken.",
  },
];

const CLOSES: readonly { readonly how: string; readonly close: (page: Page) => Promise<void> }[] = [
  { how: "its close button", close: (page) => page.getByRole("dialog", { name: "New app" }).getByRole("button", { name: "Close" }).click() },
  { how: "Cancel", close: (page) => page.getByRole("dialog", { name: "New app" }).getByRole("button", { name: "Cancel" }).click() },
  { how: "Escape", close: (page) => page.keyboard.press("Escape") },
];

for (const { what, refuse, shows } of REFUSALS) {
  for (const { how, close } of CLOSES) {
    test(`with the first-run checklist shown, a deploy refused because ${what}, then the dialog closed by ${how}: the page is reachable again`, async ({ page }) => {
      await refuse(page);
      await page.goto("/apps");
      const checklist = page.getByRole("region", { name: "Get your first app live and shared" });
      await expect(checklist).toBeVisible();

      const newApp = page.getByRole("button", { name: "New app" }).first();
      await newApp.click();
      const dialog = page.getByRole("dialog", { name: "New app" });
      await dialog.getByRole("tab", { name: "Starter" }).click();
      await dialog.getByLabel("App name").fill(uniqueSlug("refused"));
      await dialog.getByRole("button", { name: "Deploy" }).click();
      await expect(dialog.getByText(shows)).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Deploy" })).toBeEnabled();

      await close(page);
      await expect(dialog).toHaveCount(0);
      // Neither the main content nor anything around it is left hidden from screen readers.
      await expect(page.locator("#main")).toBeVisible();
      await expect(page.locator("[aria-hidden='true']:has(#main), #main[aria-hidden='true']")).toHaveCount(0);
      await expect(page.getByRole("heading", { level: 1, name: "My apps" })).toBeVisible();
      await expect(checklist).toBeVisible();
      await expectAccessible(page);
    });
  }
}
