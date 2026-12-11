import { createStaticApp, expect, expectAccessible, test } from "./fixtures.ts";

const TABS = ["Releases", "Logs", "Config & secrets", "Data", "Jobs & webhooks", "Settings"] as const;

test("every app tab is accessible, kept in the URL and reachable with arrow keys", async ({ page }) => {
  const app = await createStaticApp(page, "tabs-app");
  await page.goto(`/apps/${app.id}`);
  await expect(page.getByRole("heading", { level: 1, name: "tabs-app" })).toBeVisible();
  await expect(page.getByText("Live release")).toBeVisible();
  await expectAccessible(page);

  for (const name of TABS) {
    const tab = page.getByRole("tab", { name: new RegExp(`^${name}`) });
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expectAccessible(page);
  }
  await expect(page).toHaveURL(/\?tab=settings$/);

  // Reloading keeps the tab; arrow keys move between tabs.
  await page.reload();
  const settings = page.getByRole("tab", { name: "Settings" });
  await expect(settings).toHaveAttribute("aria-selected", "true");
  await settings.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("tab", { name: /^Jobs/ })).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/\?tab=jobs$/);
});

test("a deep link to an app's config (the Control Plane's secrets link) opens that tab", async ({ page }) => {
  const app = await createStaticApp(page, "secrets-link");
  await page.goto(`/?app=${app.id}`);
  await expect(page).toHaveURL(new RegExp(`/apps/${app.id}\\?tab=config$`));
  await expect(page.getByRole("tab", { name: "Config & secrets" })).toHaveAttribute("aria-selected", "true");
});

test("sharing: validation, invite, general access, and focus back on Share", async ({ page }) => {
  const app = await createStaticApp(page, "share-me");
  await page.goto(`/apps/${app.id}`);
  const shareButton = page.getByRole("button", { name: "Share" });
  await shareButton.click();

  const dialog = page.getByRole("dialog", { name: "Share “share-me”" });
  await expect(dialog).toBeVisible();
  const email = dialog.getByLabel("Add people by email");
  await email.fill("not-an-email");
  await dialog.getByRole("button", { name: "Invite" }).click();
  await expect(dialog.getByText("Enter an email address, like bob@acme.com.")).toBeVisible();
  await expect(email).toHaveAttribute("aria-invalid", "true");

  await email.fill("bob@acme.com");
  await dialog.getByRole("button", { name: "Invite" }).click();
  await expect(dialog.getByRole("button", { name: "Remove bob@acme.com" })).toBeVisible();
  await expect(email).toHaveValue("");

  // Users pick the visible card; the radio input itself is visually hidden.
  await dialog.getByText("Anyone at acme.com", { exact: true }).click();
  const org = dialog.getByRole("radio", { name: /Anyone at acme\.com/ });
  await expect(org).toBeChecked();
  // The data refresh that follows must not throw keyboard focus out of the dialog.
  await expect(page.getByRole("status").filter({ hasText: "Updated who can open share-me" })).toBeVisible();
  await expect(org).toBeFocused();
  await expectAccessible(page);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(shareButton).toBeFocused();
  await expect(page.getByText("Anyone at acme.com").first()).toBeVisible();
});
