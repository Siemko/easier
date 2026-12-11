import { createStaticApp, expect, expectAccessible, test } from "./fixtures.ts";

test("a new user lands on an accessible empty apps list, with the skip link first", async ({ page, user }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/apps$/);
  await expect(page.getByRole("heading", { level: 1, name: "My apps" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Deploy your first app" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Account menu: .*/ })).toContainText(user.email);
  await expectAccessible(page);

  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused();
});

test("deploying a starter from the New app dialog opens the new app", async ({ page }) => {
  await page.goto("/apps");
  const newApp = page.getByRole("button", { name: "New app" }).first();
  const dialog = page.getByRole("dialog", { name: "New app" });
  // Escape closes it and focus returns to the button that opened it.
  await newApp.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(newApp).toBeFocused();

  await newApp.click();
  await expect(dialog).toBeVisible();
  await expectAccessible(page);

  // Validation: an upload needs files.
  await dialog.getByLabel("App name").fill("from-upload");
  await dialog.getByRole("button", { name: "Deploy" }).click();
  await expect(dialog.getByText("Choose files, a folder or a .zip to deploy.")).toBeVisible();

  await dialog.getByRole("tab", { name: "Starter" }).click();
  await dialog.getByLabel("App name").fill("Team KPI");
  await dialog.getByRole("button", { name: "Deploy" }).click();

  await expect(page).toHaveURL(/\/apps\/[^/?]+$/);
  const title = page.getByRole("heading", { level: 1, name: "team-kpi" });
  await expect(title).toBeVisible();
  // Navigation moves focus to the new page's heading.
  await expect(title).toBeFocused();
  await expect(page.getByRole("status").filter({ hasText: "team-kpi is live" })).toBeVisible();
});

test("filtering, row actions and deleting through a confirmation", async ({ page }) => {
  await createStaticApp(page, "alpha-board");
  await createStaticApp(page, "beta-notes");
  await page.goto("/apps");
  const table = page.getByRole("table", { name: "My apps" });
  await expect(table.getByRole("row")).toHaveCount(3); // header + 2 apps

  await page.getByLabel("Filter apps by name, address or owner").fill("beta");
  await expect(table.getByRole("link", { name: "beta-notes", exact: true })).toBeVisible();
  await expect(table.getByRole("link", { name: "alpha-board", exact: true })).toHaveCount(0);
  await page.getByRole("radiogroup", { name: "Status" }).getByText("Paused", { exact: true }).click();
  await expect(page.getByRole("radio", { name: "Paused" })).toBeChecked();
  await expect(page.getByRole("heading", { name: "No apps match" })).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();

  await page.getByRole("button", { name: "More actions for alpha-board" }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  // The portaled menu sits outside the page landmarks by design.
  await expectAccessible(page, { disableRules: ["region"] });
  await page.getByRole("menuitem", { name: "Delete…" }).click();

  const confirm = page.getByRole("alertdialog", { name: "Delete alpha-board?" });
  await expect(confirm).toBeVisible();
  await expectAccessible(page);
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toBeHidden();
  await expect(table.getByRole("link", { name: "alpha-board", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "More actions for alpha-board" }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete app" }).click();
  await expect(table.getByRole("link", { name: "alpha-board", exact: true })).toHaveCount(0);
  await expect(table.getByRole("row")).toHaveCount(2);
});
