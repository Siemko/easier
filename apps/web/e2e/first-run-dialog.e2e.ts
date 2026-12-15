import type { Page } from "@playwright/test";
import { expect, expectAccessible, test, uniqueSlug } from "./fixtures.ts";

/**
 * Issue #45: with the first-run checklist on My apps, closing the New app dialog after a refused deploy left the
 * dashboard aria-hidden. However the deploy is refused and however the dialog is closed, the page must be reachable.
 */
const REFUSALS: readonly { readonly what: string; readonly refuse: (page: Page) => Promise<unknown>; readonly shows: string; readonly creates: boolean }[] = [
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
    creates: true,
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
    creates: false,
  },
];

const CLOSES: readonly { readonly how: string; readonly close: (page: Page) => Promise<void> }[] = [
  { how: "its close button", close: (page) => page.getByRole("dialog", { name: "New app" }).getByRole("button", { name: "Close" }).click() },
  { how: "Cancel", close: (page) => page.getByRole("dialog", { name: "New app" }).getByRole("button", { name: "Cancel" }).click() },
  { how: "Escape", close: (page) => page.keyboard.press("Escape") },
];

for (const { what, refuse, shows, creates } of REFUSALS) {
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
      // Registered before the click, so they can't be missed.
      const refreshed = creates
        ? [
            page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/v1/apps"),
            page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/v1/templates"),
          ]
        : [];
      await dialog.getByRole("button", { name: "Deploy" }).click();
      await expect(dialog.getByText(shows)).toBeVisible();
      // The refresh after the failure and the gallery remount's fetch both land while the dialog is still open: that is
      // the sequence that used to leave the dashboard hidden.
      await Promise.all(refreshed);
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

test("a user who finished onboarding and has no apps never sees the checklist, before or after the first-run check settles", async ({ page }) => {
  // Records the checklist appearing at any moment, however briefly.
  await page.addInitScript(() => {
    const w = window as unknown as { __sawChecklist: boolean };
    w.__sawChecklist = false;
    new MutationObserver(() => {
      if (document.body?.textContent?.includes("Get your first app live and shared")) w.__sawChecklist = true;
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const done = "2026-01-01T00:00:00.000Z";
  await page.route("**/v1/me/first-run", async (route) => {
    await gate;
    await route.fulfill({
      json: { signed_up_at: done, first_deploy_at: done, first_share_at: done, first_viewer_visit: { app_id: "gone", at: done } },
    });
  });
  const firstRun = page.waitForResponse((r) => new URL(r.url()).pathname === "/v1/me/first-run");
  await page.goto("/apps");
  // The dashboard paints while the check is still pending.
  await expect(page.getByRole("heading", { level: 1, name: "My apps" })).toBeVisible();
  const checklist = page.getByRole("region", { name: "Get your first app live and shared" });
  await expect(checklist).toHaveCount(0);
  release();
  await firstRun;
  // Let the answer be applied, then check again.
  await expect(page.getByRole("heading", { level: 1, name: "My apps" })).toBeVisible();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(checklist).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __sawChecklist: boolean }).__sawChecklist)).toBe(false);
});
