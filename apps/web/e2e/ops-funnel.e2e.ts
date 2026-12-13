import { createStaticApp, expect, expectAccessible, signIn, test } from "./fixtures.ts";

/** In EASIER_OPERATOR_EMAILS of the control plane playwright.config.ts starts. */
const OPERATOR = "e2e-operator@acme.com";

test("an operator finds the activation funnel in the navigation and reads it", async ({ page }) => {
  await signIn(page, OPERATOR);
  await createStaticApp(page, "funnel-one");
  await page.goto("/apps");
  const nav = page.getByRole("navigation", { name: "Main" });
  await nav.getByRole("link", { name: "Activation funnel" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Activation funnel" })).toBeVisible();

  const weekly = page.getByRole("table", { name: "Week by week" });
  await expect(weekly.getByRole("columnheader", { name: "First deploys" })).toBeVisible();
  await expect(weekly.locator("tbody tr")).toHaveCount(8);
  const cohorts = page.getByRole("table", { name: "By sign-up cohort" });
  await expect(cohorts.getByRole("columnheader", { name: "Deploy → share" })).toBeVisible();
  await expect(page.getByRole("table", { name: "By channel of the first deploy" }).getByRole("rowheader", { name: "All" })).toBeVisible();
  await expect(page.getByText(/accounts? excluded/)).toBeVisible();
  // No one's email: aggregates only.
  await expect(page.locator("main")).not.toContainText("@acme.com");
  await expectAccessible(page);

  await page.getByLabel("Weeks").selectOption("4");
  await expect(weekly.locator("tbody tr")).toHaveCount(4);
});

test("people who aren't operators don't see it, and the page says it's for operators", async ({ page }) => {
  await page.goto("/apps");
  await expect(page.getByRole("heading", { level: 1, name: "My apps" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Activation funnel" })).toHaveCount(0);

  await page.goto("/ops/funnel");
  await expect(page.getByRole("heading", { level: 1, name: "Activation funnel" })).toBeVisible();
  await expect(page.getByText("Operators only")).toBeVisible();
  await expect(page.getByRole("table")).toHaveCount(0);
  await expectAccessible(page);
});
