import type { Page } from "@playwright/test";
import { type AppRef, createStaticApp, expect, expectAccessible, test } from "./fixtures.ts";

/**
 * The dev control plane has no GitHub, so `preview` is an ordinary app shown as a PR's preview of `parent`: its list
 * entry and status carry `preview_of`, as the control plane sends them for real previews (issue #24).
 */
async function asPreviewOf(page: Page, preview: AppRef, parent: AppRef | null) {
  const patch = (a: Record<string, unknown>) =>
    a["id"] === preview.id
      ? { ...a, is_preview: true, preview_of: parent ? { id: parent.id, slug: parent.slug } : null }
      : a;
  await page.route("**/v1/apps", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as { apps: Record<string, unknown>[] };
    await route.fulfill({ response, json: { ...body, apps: body.apps.map(patch) } });
  });
  await page.route(`**/v1/apps/${preview.id}/status`, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { app: Record<string, unknown> };
    await route.fulfill({ response, json: { ...body, app: patch(body.app) } });
  });
}

test("a preview says whose preview it is, and its Share dialog sends people to the parent's", async ({ page }) => {
  const parent = await createStaticApp(page, "parent-app");
  const preview = await createStaticApp(page, "pr-3-parent-app");
  await asPreviewOf(page, preview, parent);
  const shareCalls: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "PUT" && r.url().endsWith("/shares")) shareCalls.push(r.url());
  });

  await page.goto("/apps");
  const row = page.getByRole("row", { name: new RegExp(preview.slug) });
  await expect(row.getByText(`Preview of ${parent.slug}`)).toBeVisible();
  await expect(page.getByRole("row", { name: new RegExp(`^${parent.slug}`) }).getByText(/Preview of/)).toHaveCount(0);

  await page.goto(`/apps/${preview.id}`);
  await expect(page.getByRole("link", { name: `Preview of ${parent.slug}` })).toHaveAttribute("href", `/apps/${parent.id}`);
  const shareButton = page.getByRole("button", { name: "Share" });
  await shareButton.click();
  const dialog = page.getByRole("dialog", { name: `Share “${preview.slug}”` });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(`This is a preview of ${parent.slug}`)).toBeVisible();
  // Read-only: no invite form, no access choice, no Remove buttons; the link can still be copied.
  await expect(dialog.getByLabel("Add people by email")).toHaveCount(0);
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: /^Remove / })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Copy link" })).toBeVisible();
  await expect(dialog.getByText("Restricted: Only people added above can open it.")).toBeVisible();
  await expectAccessible(page);

  // The note's button moves the dialog to the parent, focus on its email field.
  await dialog.getByRole("button", { name: `Share ${parent.slug}` }).click();
  const parentDialog = page.getByRole("dialog", { name: `Share “${parent.slug}”` });
  await expect(parentDialog).toBeVisible();
  await expect(parentDialog.getByLabel("Add people by email")).toBeFocused();
  await expect(parentDialog.getByRole("radio", { name: /Restricted/ })).toBeChecked();
  await expectAccessible(page);
  await page.keyboard.press("Escape");
  await expect(parentDialog).toBeHidden();
  await expect(shareButton).toBeFocused();
  expect(shareCalls).toEqual([]);
});

test("a preview whose parent you can't see is read-only too, without naming it", async ({ page }) => {
  const preview = await createStaticApp(page, "pr-4-hidden");
  await asPreviewOf(page, preview, null);
  await page.goto("/apps");
  await expect(page.getByRole("row", { name: new RegExp(preview.slug) }).getByText("Preview", { exact: true })).toBeVisible();

  await page.goto(`/apps/${preview.id}`);
  await page.getByRole("button", { name: "Share" }).click();
  const dialog = page.getByRole("dialog", { name: `Share “${preview.slug}”` });
  await expect(dialog.getByText("This is a pull request's preview")).toBeVisible();
  await expect(dialog.getByLabel("Add people by email")).toHaveCount(0);
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: /^Share / })).toHaveCount(0);
  await expectAccessible(page);
});
