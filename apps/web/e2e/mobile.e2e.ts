import { createStaticApp, expect, expectAccessible, test } from "./fixtures.ts";

test("phone: no horizontal scroll, drawer navigation, accessible", async ({ page }) => {
  const app = await createStaticApp(page, "pocket-app");
  await page.goto("/apps");
  await expect(page.getByRole("heading", { level: 1, name: "My apps" })).toBeVisible();
  await expectAccessible(page);

  const openNav = page.getByRole("button", { name: "Open navigation" });
  await openNav.click();
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await expect(drawer).toBeVisible();
  await expectAccessible(page);
  await drawer.getByRole("link", { name: /Tokens & sessions/ }).click();
  await expect(drawer).toBeHidden();
  await expect(page.getByRole("heading", { level: 1, name: "Tokens & sessions" })).toBeVisible();

  await page.goto(`/apps/${app.id}`);
  await expect(page.getByRole("heading", { level: 1, name: "pocket-app" })).toBeVisible();
  await expect(page.getByText("Live release")).toBeVisible();
  for (const path of ["/apps", `/apps/${app.id}`, `/apps/${app.id}?tab=logs`, "/settings", "/connectors"]) {
    await page.goto(path);
    await expect(page.locator("[data-page-title]")).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `horizontal overflow on ${path}`).toBeLessThanOrEqual(0);
  }
});
