/**
 * The maker's path through the dashboard (issue #15): drop a folder, see it deploy (or what to fix), share it with the
 * right people, and read what each app is doing in plain words.
 */
import type { Page } from "@playwright/test";
import { api, createStaticApp, expect, expectAccessible, signIn, test, uniqueSlug } from "./fixtures.ts";

/** A drag of these files, built in the page (as a drag from the desktop would carry them). */
async function dragOf(page: Page, files: Record<string, string>) {
  return page.evaluateHandle((entries) => {
    const dt = new DataTransfer();
    for (const [name, text] of Object.entries(entries)) dt.items.add(new File([text], name, { type: "text/plain" }));
    return dt;
  }, files);
}

test("dropping files anywhere on the apps page opens New app with them picked, and deploys them", async ({ page }) => {
  await page.goto("/apps");
  await expect(page.getByRole("heading", { name: "Deploy your first app" })).toBeVisible();
  const drag = await dragOf(page, {
    "index.html": "<!doctype html><title>Dropped</title><h1>Dropped</h1>",
    "style.css": "h1 { color: hotpink }",
  });

  // Anywhere: here, the page header, nowhere near a drop box.
  await page.dispatchEvent(".ui-page-head", "dragenter", { dataTransfer: drag });
  await page.dispatchEvent(".ui-page-head", "dragover", { dataTransfer: drag });
  await expect(page.locator(".page-drop")).toContainText("Drop to deploy");
  await page.dispatchEvent(".ui-page-head", "drop", { dataTransfer: drag });
  await expect(page.locator(".page-drop")).toHaveCount(0);

  const dialog = page.getByRole("dialog", { name: "New app" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("tab", { name: "Upload" })).toHaveAttribute("aria-selected", "true");
  await expect(dialog.getByRole("status").filter({ hasText: /^2 files/ })).toBeVisible();
  await expectAccessible(page);

  const slug = uniqueSlug("dropped-site");
  await dialog.getByLabel("App name").fill(slug);
  await dialog.getByRole("button", { name: "Deploy" }).click();
  await expect(page).toHaveURL(/\/apps\/[^/?]+$/);
  await expect(page.getByRole("heading", { level: 1, name: slug })).toBeVisible();
});

test("a drop on an open dialog stays in that dialog, and dragging text around the page does nothing", async ({ page }) => {
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "Starter" }).click();
  const drag = await dragOf(page, { "landing.html": "<h1>hi</h1>" });
  await page.dispatchEvent("#new-app-form", "dragover", { dataTransfer: drag });
  await page.dispatchEvent("#new-app-form", "drop", { dataTransfer: drag });
  // The dialog switched to Upload with the file, and suggested its name; no second dialog, no page overlay.
  await expect(dialog.getByRole("tab", { name: "Upload" })).toHaveAttribute("aria-selected", "true");
  await expect(dialog.getByRole("status").filter({ hasText: /^1 file/ })).toBeVisible();
  await expect(dialog.getByLabel("App name")).toHaveValue("landing");
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await expect(page.locator(".page-drop")).toHaveCount(0);
  await page.keyboard.press("Escape");

  const text = await page.evaluateHandle(() => {
    const dt = new DataTransfer();
    dt.setData("text/plain", "just some text");
    return dt;
  });
  await page.dispatchEvent(".ui-page-head", "dragenter", { dataTransfer: text });
  await page.dispatchEvent(".ui-page-head", "drop", { dataTransfer: text });
  await expect(page.locator(".page-drop")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a deploy shows its progress, and a refusal says what went wrong and what to fix, next to the form", async ({ page }) => {
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  // Built here so no scanner mistakes this test for a leak: an AWS access key id's shape.
  const key = `AKIA${"Q".repeat(16)}`;
  await dialog.getByLabel("Choose files").setInputFiles({
    name: "index.html",
    mimeType: "text/html",
    buffer: Buffer.from(`<h1>hi</h1>\n<script>const key = "${key}";</script>\n`),
  });
  await dialog.getByLabel("App name").fill(uniqueSlug("leaky"));

  // Hold the upload, to see where the deploy is.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/v1/apps/*/deploy", async (route) => {
    await held;
    await route.continue();
  });
  await dialog.getByRole("button", { name: "Deploy" }).click();
  await expect(dialog.getByRole("progressbar", { name: "Deploy progress" })).toBeVisible();
  await expect(dialog.getByRole("status").filter({ hasText: "Uploading and publishing…" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Deploying…" })).toBeDisabled();
  release();

  const problem = dialog.getByRole("alert");
  await expect(problem).toContainText("Your files contain a password or API key");
  await expect(problem).toContainText("Config & secrets");
  await expect(problem).toContainText("index.html, line 2");
  // Said once, in the dialog: no toast on top, and the form is ready for another go.
  await expect(page.locator(".ui-toast")).toHaveCount(0);
  await expect(dialog.getByRole("progressbar")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Deploy" })).toBeEnabled();
  await expectAccessible(page);

  // Fixed, then deployed again from the same dialog: the refusal doesn't stand in the way.
  await page.unroute("**/v1/apps/*/deploy");
  await dialog.getByLabel("Choose files").setInputFiles({ name: "index.html", mimeType: "text/html", buffer: Buffer.from("<h1>hi</h1>\n") });
  await dialog.getByRole("button", { name: "Deploy" }).click();
  await expect(page).toHaveURL(/\/apps\/[^/?]+$/);
});

test("sharing starts with who should open it, ends with the link to send, and shows what someone would see", async ({ page }) => {
  const app = await createStaticApp(page, "guided-share");
  await page.goto("/apps");
  await page.getByRole("button", { name: `Share ${app.slug}` }).click();
  const dialog = page.getByRole("dialog", { name: `Share “${app.slug}”` });
  await expect(dialog.getByRole("heading", { name: "Who should open this?" })).toBeVisible();
  // One question at a time: the full settings wait for the answer.
  await expect(dialog.getByLabel("Add people by email")).toHaveCount(0);
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  await expectAccessible(page);

  await dialog.getByRole("button", { name: /^Everyone at acme\.com/ }).click();
  const org = dialog.getByRole("radio", { name: /Anyone at acme\.com/ });
  await expect(org).toBeChecked();
  await expect(org).toBeFocused();
  await dialog.getByRole("button", { name: "Save general access" }).click();
  await expect(dialog.getByText("Everyone at acme.com can open it now")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Copy the link" })).toBeVisible();

  // See it as Sarah (and Tom, outside the org): worked out from the sharing, nothing opened as them.
  await dialog.getByText("See it as someone else").click();
  const theirEmail = dialog.getByLabel("Their email");
  await theirEmail.fill("sarah@acme.com");
  await expect(dialog.locator(".share-check-result")).toContainText("sarah@acme.com can open it");
  await theirEmail.fill("tom@gmail.com");
  await expect(dialog.locator(".share-check-result")).toContainText("tom@gmail.com can't open it yet");
  await expect(dialog.locator(".share-check-result")).toContainText("Request access");
  await expectAccessible(page);

  // Reopened once it's shared: straight to the settings.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: `Share ${app.slug}` }).click();
  await expect(dialog.getByLabel("Add people by email")).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Who should open this?" })).toHaveCount(0);
});

test("the success message never claims more than the saved sharing: saving Restricted after Public takes it away", async ({
  page,
  user,
}) => {
  // New Free accounts go public only after an operator's review: the operator (playwright.config.ts) approves this one.
  await signIn(page, "e2e-operator@acme.com");
  await api(page, `/v1/ops/abuse/accounts/${encodeURIComponent(user.email)}/approve-public-sharing`, { method: "POST", body: {} });
  await signIn(page, user.email);
  const app = await createStaticApp(page, "narrowed-share");
  await page.goto("/apps");
  await page.getByRole("button", { name: `Share ${app.slug}` }).click();
  const dialog = page.getByRole("dialog", { name: `Share “${app.slug}”` });
  await dialog.getByRole("button", { name: /^Anyone with the link/ }).click();
  const save = dialog.getByRole("button", { name: "Save general access" });
  await save.click();
  // Announced from a live region that was there before the message.
  const status = dialog.getByRole("status").filter({ hasText: "Anyone with the link can open it now" });
  await expect(status).toBeVisible();

  // Staging a narrower choice already takes the claim back; saving it keeps it gone.
  await dialog.getByText("Restricted", { exact: true }).click();
  await expect(dialog.getByText("Anyone with the link can open it now")).toHaveCount(0);
  await save.click();
  await expect(save).toBeHidden();
  await expect(dialog.getByRole("radio", { name: /Restricted/ })).toBeChecked();
  await expect(dialog.getByText(/can open it now/)).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Copy the link" })).toHaveCount(0);

  // A person added, then removed: their "can open it now" goes with them.
  await dialog.getByLabel("Add people by email").fill("bob@acme.com");
  await dialog.getByRole("button", { name: "Invite" }).click();
  await expect(dialog.getByText("bob@acme.com can open it now")).toBeVisible();
  await dialog.getByRole("button", { name: "Remove bob@acme.com" }).click();
  await expect(dialog.getByRole("button", { name: "Remove bob@acme.com" })).toHaveCount(0);
  await expect(dialog.getByText("bob@acme.com can open it now")).toHaveCount(0);
});

test("app states say what they mean for visitors, sleep included", async ({ page }) => {
  const app = await createStaticApp(page, "sleepy");
  // The dev control plane runs no containers: the list says this one is a database app that fell asleep.
  await page.route("**/v1/apps", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as { apps: Record<string, unknown>[] };
    const apps = body.apps.map((a) =>
      a["id"] === app.id ? { ...a, runtime_tier: "container", db_engine: "sqlite", container_state: "asleep" } : a,
    );
    await route.fulfill({ response, json: { ...body, apps } });
  });
  await page.goto("/apps");
  const row = page.getByRole("row", { name: new RegExp(app.slug) });
  await expect(row).toContainText("Asleep");
  await expect(row).toContainText("Wakes in about a minute when someone opens it");
  await expectAccessible(page);
});

test("an empty Shared with me says how to get something there", async ({ page }) => {
  // Other tests share apps with everyone at acme.com: someone from an organization nobody shares with.
  const email = `${uniqueSlug("loner")}@${uniqueSlug("nobody-shares")}.test`;
  await signIn(page, email);
  await page.goto("/shared");
  await expect(page.getByRole("heading", { name: "Nothing shared with you yet" })).toBeVisible();
  await expect(page.locator(".ui-empty code")).toHaveText(email);
  await expect(page.getByRole("button", { name: "Copy your email" })).toBeVisible();
  await expectAccessible(page);
});
