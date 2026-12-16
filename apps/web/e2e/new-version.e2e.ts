/**
 * Updating an app that exists: "Deploy new version" on its page (or a drop there) uploads a new release to that app,
 * and New app says so when the name typed is already one of your apps.
 */
import type { Page } from "@playwright/test";
import { api, createStaticApp, expect, expectAccessible, signIn, test, uniqueSlug } from "./fixtures.ts";

const releasesOf = (page: Page) => page.getByRole("list", { name: "Releases, newest first" });

test("Deploy new version on an app's page uploads a new release to it, and stays on the page", async ({ page }) => {
  const app = await createStaticApp(page, "update-me");
  await page.goto(`/apps/${app.id}?tab=releases`);
  await expect(releasesOf(page).getByRole("listitem")).toHaveCount(1);

  await page.getByRole("button", { name: "Deploy new version" }).click();
  const dialog = page.getByRole("dialog", { name: `New version of ${app.slug}` });
  await expect(dialog).toBeVisible();
  // Upload only, and no name to pick: the release goes to this app.
  await expect(dialog.getByRole("tab")).toHaveCount(0);
  await expect(dialog.getByLabel("App name")).toHaveCount(0);
  await expectAccessible(page);

  await dialog.getByLabel("Choose files").setInputFiles({ name: "index.html", mimeType: "text/html", buffer: Buffer.from("<h1>v2</h1>") });
  await dialog.getByRole("button", { name: "Deploy new version" }).click();
  await expect(dialog).toBeHidden();

  await expect(page).toHaveURL(new RegExp(`/apps/${app.id}\\?tab=releases$`));
  await expect(page.getByRole("status").filter({ hasText: `${app.slug} is live` })).toBeVisible();
  const second = releasesOf(page).getByRole("listitem").filter({ hasText: "#2" });
  await expect(second).toContainText("Live");
  // Focus is back on the button that opened the dialog.
  await expect(page.getByRole("button", { name: "Deploy new version" })).toBeFocused();
});

test("dropping a folder on an app's page opens Deploy new version with it picked", async ({ page }) => {
  const app = await createStaticApp(page, "drop-update");
  await page.goto(`/apps/${app.id}`);
  const drag = await page.evaluateHandle(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(["<h1>dropped v2</h1>"], "index.html", { type: "text/html" }));
    return dt;
  });
  await page.dispatchEvent(".ui-page-head", "dragenter", { dataTransfer: drag });
  await page.dispatchEvent(".ui-page-head", "dragover", { dataTransfer: drag });
  await expect(page.locator(".page-drop")).toContainText(`Drop to update ${app.slug}`);
  await page.dispatchEvent(".ui-page-head", "drop", { dataTransfer: drag });

  const dialog = page.getByRole("dialog", { name: `New version of ${app.slug}` });
  await expect(dialog.getByRole("status").filter({ hasText: /^1 file/ })).toBeVisible();
  await dialog.getByRole("button", { name: "Deploy new version" }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole("tab", { name: /^Releases/ }).click();
  await expect(releasesOf(page).getByRole("listitem").filter({ hasText: "#2" })).toContainText("Live");
});

test("an editor who doesn't own the app can deploy a new version of it", async ({ page, user }) => {
  const app = await createStaticApp(page, "team-board");
  const editor = `${uniqueSlug("editor")}@acme.com`;
  await api(page, `/v1/apps/${app.id}/shares`, { method: "PUT", body: { grant: { email: editor, role: "editor" } } });

  await signIn(page, editor);
  await page.goto(`/apps/${app.id}`);
  await page.getByRole("button", { name: "Deploy new version" }).click();
  const dialog = page.getByRole("dialog", { name: `New version of ${app.slug}` });
  await dialog.getByLabel("Choose files").setInputFiles({ name: "index.html", mimeType: "text/html", buffer: Buffer.from("<h1>by the editor</h1>") });
  await dialog.getByRole("button", { name: "Deploy new version" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("status").filter({ hasText: `${app.slug} is live` })).toBeVisible();

  // Still the owner's one app: nothing was created under the editor's name.
  const { apps } = await api<{ apps: { slug: string; owner_email: string }[] }>(page, "/v1/apps");
  expect(apps.filter((a) => a.slug === app.slug)).toEqual([expect.objectContaining({ owner_email: user.email })]);
});

test("an app you can only open has no Deploy new version", async ({ page }) => {
  const app = await createStaticApp(page, "view-only");
  const viewer = `${uniqueSlug("viewer")}@acme.com`;
  await api(page, `/v1/apps/${app.id}/shares`, { method: "PUT", body: { grant: { email: viewer, role: "user" } } });
  await signIn(page, viewer);
  await page.goto(`/apps/${app.id}`);
  await expect(page.getByRole("heading", { level: 1, name: app.slug })).toBeVisible();
  await expect(page.getByRole("button", { name: "Deploy new version" })).toHaveCount(0);
});

test("New app says when the name is already one of your apps, and that deploying updates it", async ({ page }) => {
  const app = await createStaticApp(page, "lunch-menu");
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByLabel("Choose files").setInputFiles({ name: "index.html", mimeType: "text/html", buffer: Buffer.from("<h1>new menu</h1>") });

  await dialog.getByLabel("App name").fill(`${app.slug}-2`);
  await expect(dialog.getByText(`This updates ${app.slug}`)).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Deploy", exact: true })).toBeVisible();

  await dialog.getByLabel("App name").fill(app.slug);
  await expect(dialog.getByText(`This updates ${app.slug}`)).toBeVisible();
  await expect(dialog).toContainText(`You already have an app called ${app.slug}.`);
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Deploy new version" }).click();

  await expect(page).toHaveURL(new RegExp(`/apps/${app.id}$`));
  await page.getByRole("tab", { name: /^Releases/ }).click();
  await expect(releasesOf(page).getByRole("listitem").filter({ hasText: "#2" })).toContainText("Live");
});

test("the apps list says when each app was last deployed, and the row menu offers a new version", async ({ page }) => {
  const app = await createStaticApp(page, "deployed-list");
  const empty = uniqueSlug("never-deployed");
  await api(page, "/v1/apps", { method: "POST", body: { name: empty } });
  await page.goto("/apps");

  const row = (slug: string) => page.getByRole("row").filter({ has: page.getByRole("link", { name: slug, exact: true }) });
  await expect(row(app.slug)).toContainText("Deployed just now");
  await expect(row(empty)).toContainText("Not deployed");
  await expect(row(empty)).not.toContainText("Live");
  await expect(row(empty)).not.toContainText("Deployed");

  await row(app.slug).getByRole("button", { name: `More actions for ${app.slug}` }).click();
  await page.getByRole("menuitem", { name: "Deploy new version…" }).click();
  await expect(page.getByRole("dialog", { name: `New version of ${app.slug}` })).toBeVisible();
});

test("an app with nothing deployed says so, and offers to deploy files to it", async ({ page }) => {
  const slug = uniqueSlug("still-empty");
  const { app } = await api<{ app: { id: string } }>(page, "/v1/apps", { method: "POST", body: { name: slug } });
  await page.goto(`/apps/${app.id}`);
  await expect(page.locator(".app-head-meta")).toContainText("Not deployed");
  const callout = page.locator(".ui-callout").filter({ hasText: "Nothing is online yet" });
  await expect(callout).toBeVisible();
  await expectAccessible(page);

  await callout.getByRole("button", { name: "Deploy files" }).click();
  const dialog = page.getByRole("dialog", { name: `New version of ${slug}` });
  await dialog.getByLabel("Choose files").setInputFiles({ name: "index.html", mimeType: "text/html", buffer: Buffer.from("<h1>at last</h1>") });
  await dialog.getByRole("button", { name: "Deploy new version" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".app-head-meta")).toContainText("Live");
  await expect(callout).toHaveCount(0);
});
