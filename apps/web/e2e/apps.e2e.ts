import { createStaticApp, expect, expectAccessible, nextRefresh, test, uniqueSlug } from "./fixtures.ts";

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
  // The name becomes a slug ("Team KPI" → "team-kpi").
  const slug = uniqueSlug("team-kpi");
  await dialog.getByLabel("App name").fill(slug.replace("team-kpi", "Team KPI"));
  await dialog.getByRole("button", { name: "Deploy" }).click();

  await expect(page).toHaveURL(/\/apps\/[^/?]+$/);
  const title = page.getByRole("heading", { level: 1, name: slug });
  await expect(title).toBeVisible();
  // Navigation moves focus to the new page's heading.
  await expect(title).toBeFocused();
  await expect(page.getByRole("status").filter({ hasText: `${slug} is live` })).toBeVisible();
});

test("filtering, row actions and deleting through a confirmation", async ({ page }) => {
  const { slug: alpha } = await createStaticApp(page, "alpha-board");
  const { slug: beta } = await createStaticApp(page, "beta-notes");
  await page.goto("/apps");
  const table = page.getByRole("table", { name: "My apps" });
  await expect(table.getByRole("row")).toHaveCount(3); // header + 2 apps

  await page.getByLabel("Filter apps by name, address or owner").fill("beta");
  await expect(table.getByRole("link", { name: beta, exact: true })).toBeVisible();
  await expect(table.getByRole("link", { name: alpha, exact: true })).toHaveCount(0);
  await page.getByRole("radiogroup", { name: "Status" }).getByText("Paused", { exact: true }).click();
  await expect(page.getByRole("radio", { name: "Paused" })).toBeChecked();
  await expect(page.getByRole("heading", { name: "No apps match" })).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();

  await page.getByRole("button", { name: `More actions for ${alpha}` }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  // The portaled menu sits outside the page landmarks by design.
  await expectAccessible(page, { disableRules: ["region"] });
  await page.getByRole("menuitem", { name: "Delete…" }).click();

  const confirm = page.getByRole("alertdialog", { name: `Delete ${alpha}?` });
  await expect(confirm).toBeVisible();
  // The menu closes as the dialog opens (its popup leaves the DOM a frame later).
  await expect(page.locator(".ui-menu")).toHaveCount(0);
  await expectAccessible(page);
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toBeHidden();
  await expect(table.getByRole("link", { name: alpha, exact: true })).toBeVisible();
  // The menu item that opened it is gone: focus returns to the row's menu button, not <body>.
  await expect(page.getByRole("button", { name: `More actions for ${alpha}` })).toBeFocused();

  await page.getByRole("button", { name: `More actions for ${alpha}` }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete app" }).click();
  await expect(table.getByRole("link", { name: alpha, exact: true })).toHaveCount(0);
  await expect(table.getByRole("row")).toHaveCount(2);
  // Its row is gone too: focus lands on the page heading.
  await expect(page.getByRole("heading", { level: 1, name: "My apps" })).toBeFocused();
});

test("background refreshes keep focus on a row and an open row menu", async ({ page }) => {
  const { slug: one } = await createStaticApp(page, "steady-one");
  const { slug: two } = await createStaticApp(page, "steady-two");
  await page.goto("/apps");
  const share = page.getByRole("button", { name: `Share ${one}` });
  await share.focus();
  await nextRefresh(page, ["/v1/apps", "/v1/approvals"]);
  await expect(share).toBeFocused();

  await page.getByRole("button", { name: `More actions for ${two}` }).click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await page.keyboard.press("ArrowDown");
  const focused = page.locator(":focus");
  await expect(focused).toHaveAttribute("role", "menuitem");
  const item = (await focused.textContent()) ?? "";
  await nextRefresh(page, ["/v1/apps", "/v1/approvals"]);
  await expect(menu).toBeVisible();
  await expect(focused).toHaveAttribute("role", "menuitem");
  await expect(focused).toHaveText(item);
});

test("the New app dialog refuses oversized uploads and recovers from unreadable files", async ({ page }) => {
  const deploys: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname.startsWith("/v1/apps")) deploys.push(r.url());
  });
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  const files = dialog.getByLabel("Choose files");
  const deploy = dialog.getByRole("button", { name: "Deploy" });

  // Over the Control Plane's zip limit: said at once, never read or sent.
  await files.setInputFiles({ name: "huge.zip", mimeType: "application/zip", buffer: Buffer.alloc(10 * 1024 * 1024 + 1) });
  await expect(dialog.getByRole("alert")).toContainText("over 10 MB");
  await dialog.getByLabel("App name").fill("too-big");
  await deploy.click();
  await expect(dialog.getByRole("alert")).toContainText("over 10 MB");
  await expect(deploy).toBeEnabled();

  // A file the browser can't read: the error shows and the dialog stays usable.
  await files.setInputFiles({ name: "index.html", mimeType: "text/html", buffer: Buffer.from("<h1>hi</h1>") });
  await page.evaluate(() => {
    Blob.prototype.arrayBuffer = () => Promise.reject(new DOMException("The file could not be read.", "NotReadableError"));
  });
  await deploy.click();
  await expect(dialog.getByRole("alert")).toContainText("Couldn't read the files you picked");
  await expect(deploy).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeEnabled();
  expect(deploys).toEqual([]);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
});
