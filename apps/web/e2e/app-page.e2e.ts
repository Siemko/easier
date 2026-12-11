import { api, createStaticApp, expect, expectAccessible, nextRefresh, test } from "./fixtures.ts";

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

test("background refreshes keep a draft secret and focus on a release's button", async ({ page }) => {
  const app = await createStaticApp(page, "draft-keeper");
  await api(page, `/v1/apps/${app.id}/deploy`, { method: "POST", body: { files: { "index.html": "<h1>v2</h1>" } } });
  await page.goto(`/apps/${app.id}?tab=config`);
  const key = page.getByLabel("Key", { exact: true });
  const value = page.getByLabel("Value", { exact: true });
  await key.fill("API_KEY");
  await value.fill("not-saved-yet");
  // Both the app list (store) and this app's details poll in the background.
  await nextRefresh(page, ["/v1/apps", `/v1/apps/${app.id}/status`]);
  await expect(key).toHaveValue("API_KEY");
  await expect(value).toHaveValue("not-saved-yet");

  await page.getByRole("tab", { name: /^Releases/ }).click();
  const rollBack = page.getByRole("button", { name: "Roll back to release #1" });
  await rollBack.focus();
  await nextRefresh(page, ["/v1/apps", `/v1/apps/${app.id}/status`]);
  await expect(rollBack).toBeFocused();
});

test("a confirmation never outlives its page: Back closes it, and nothing is deleted", async ({ page }) => {
  const alpha = await createStaticApp(page, "alpha-keep");
  const beta = await createStaticApp(page, "beta-keep");
  await page.goto(`/apps/${beta.id}`);
  await expect(page.getByRole("heading", { level: 1, name: "beta-keep" })).toBeVisible();
  // An in-app link to alpha (client-side navigation, so Back stays in the same page).
  await page.evaluate((href) => {
    const a = Object.assign(document.createElement("a"), { href, textContent: "to alpha" });
    document.querySelector("main")!.append(a);
    a.click();
  }, `/apps/${alpha.id}?tab=settings`);
  await expect(page.getByRole("heading", { level: 1, name: "alpha-keep" })).toBeVisible();

  const deletes: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "DELETE") deletes.push(r.url());
  });
  await page.getByRole("button", { name: "Delete app…" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete alpha-keep?" });
  await expect(confirm).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { level: 1, name: "beta-keep" })).toBeVisible();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(deletes).toEqual([]);
  const { apps } = await api<{ apps: { id: string }[] }>(page, "/v1/apps");
  expect(apps.map((a) => a.id).sort()).toEqual([alpha.id, beta.id].sort());
});

test("a panel whose data fails to load says so, with a Retry", async ({ page }) => {
  const app = await createStaticApp(page, "flaky-db");
  // The real response's headers (CORS), with a failure in place of its body.
  await page.route("**/v1/apps/*/db", async (route) =>
    route.fulfill({
      response: await route.fetch(),
      status: 503,
      body: JSON.stringify({ error: "unavailable", message: "Database is unavailable" }),
    }),
  );
  await page.goto(`/apps/${app.id}?tab=data`);
  const panel = page.getByRole("tabpanel", { name: "Data" });
  const alert = panel.getByRole("alert");
  await expect(alert).toContainText("Couldn't load the database");
  await expect(alert).toContainText("Database is unavailable");
  await expect(panel.getByText("No database yet")).toHaveCount(0);
  await expectAccessible(page);

  await page.unroute("**/v1/apps/*/db");
  await alert.getByRole("button", { name: "Retry" }).click();
  await expect(panel.getByRole("heading", { name: "No database yet" })).toBeVisible();
  await expect(panel.getByRole("alert")).toHaveCount(0);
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

  // General access is staged: arrowing through the radios (which selects as it goes) sends nothing.
  const shareCalls: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "PUT" && r.url().endsWith("/shares")) shareCalls.push(r.postData() ?? "");
  });
  const restricted = dialog.getByRole("radio", { name: /Restricted/ });
  const org = dialog.getByRole("radio", { name: /Anyone at acme\.com/ });
  const anyone = dialog.getByRole("radio", { name: /Anyone with the link/ });
  await restricted.focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(anyone).toBeChecked();
  const save = dialog.getByRole("button", { name: "Save general access" });
  await expect(save).toBeVisible();
  expect(shareCalls).toEqual([]);
  expect((await api<{ app: { visibility: string } }>(page, `/v1/apps/${app.id}/status`)).app.visibility).toBe("restricted");

  // Users pick the visible card; the radio input itself is visually hidden. Save applies it.
  await dialog.getByText("Anyone at acme.com", { exact: true }).click();
  await expect(org).toBeChecked();
  expect(shareCalls).toEqual([]);
  await save.click();
  await expect(page.getByRole("status").filter({ hasText: "Updated who can open share-me" })).toBeVisible();
  expect(shareCalls).toEqual([JSON.stringify({ visibility: "org" })]);
  await expect(save).toBeHidden();
  // The Save button is gone and data refreshed: keyboard focus stays in the dialog, on the choice.
  await expect(org).toBeChecked();
  await expect(org).toBeFocused();
  await expectAccessible(page);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(shareButton).toBeFocused();
  await expect(page.getByText("Anyone at acme.com").first()).toBeVisible();
});
