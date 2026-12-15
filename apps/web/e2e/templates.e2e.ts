import { api, expect, expectAccessible, nextRefresh, test } from "./fixtures.ts";

test("first run: a template is live in one click, then the checklist walks through share and open", async ({ page }) => {
  await page.goto("/apps");
  const checklist = page.getByRole("region", { name: "Get your first app live and shared" });
  await expect(checklist).toBeVisible();
  await expect(checklist.getByText("0 of 3 done")).toBeVisible();
  await expect(checklist.getByRole("button", { name: "Deploy Prototype page" })).toBeEnabled();
  await expectAccessible(page);

  await checklist.getByRole("button", { name: "Deploy Prototype page" }).click();
  await expect(page.getByRole("status").filter({ hasText: /prototype-[0-9a-f]{4} is live/ })).toBeVisible();
  const table = page.getByRole("table", { name: "My apps" });
  await expect(table.getByRole("link", { name: /^prototype-[0-9a-f]{4}$/ })).toBeVisible();
  const slug = (await table.getByRole("link", { name: /^prototype-[0-9a-f]{4}$/ }).textContent())!.trim();

  // Step 2: share. The button opens the app's Share dialog.
  await expect(checklist.getByText("1 of 3 done")).toBeVisible();
  await expect(checklist.getByText(`Only you can open ${slug} right now.`)).toBeVisible();
  await checklist.getByRole("button", { name: "Share it now" }).click();
  await expect(page.getByRole("dialog", { name: new RegExp(slug) })).toBeVisible();
  await page.keyboard.press("Escape");

  // Shared (through the API here; the Share dialog has its own tests): step 3 offers the link.
  const { apps } = await api<{ apps: Array<{ id: string; slug: string }> }>(page, "/v1/apps");
  const app = apps.find((a) => a.slug === slug)!;
  await api(page, `/v1/apps/${app.id}/shares`, { method: "PUT", body: { grant: { email: "teammate@acme.com", role: "user" } } });
  await nextRefresh(page, ["/v1/apps"]);
  await expect(checklist.getByText("2 of 3 done")).toBeVisible();
  await expect(checklist.getByRole("button", { name: "Copy link" })).toBeVisible();
  await expectAccessible(page);

  // Unshared again: the share happened, so the step stays done (the funnel's first share).
  await api(page, `/v1/apps/${app.id}/shares`, { method: "PUT", body: { remove_email: "teammate@acme.com" } });
  await page.reload();
  await expect(checklist.getByText("2 of 3 done")).toBeVisible();

  // Dismissed: it stays gone (remembered in this browser).
  await checklist.getByRole("button", { name: "Dismiss the checklist" }).click();
  await expect(checklist).toBeHidden();
  await page.reload();
  await expect(page.getByRole("table", { name: "My apps" })).toBeVisible();
  await expect(checklist).toHaveCount(0);
});

test("the Templates page deploys a template and opens the new app", async ({ page }) => {
  await page.goto("/templates");
  await expect(page.getByRole("heading", { level: 1, name: "Templates" })).toBeVisible();
  for (const name of ["Prototype page", "Dashboard from a CSV", "Form → SQLite", "Webhook logger"]) {
    await expect(page.getByRole("heading", { level: 2, name })).toBeVisible();
  }
  await expectAccessible(page);

  await page.getByRole("button", { name: "Deploy Dashboard from a CSV" }).click();
  await expect(page).toHaveURL(/\/apps\/[^/?]+$/);
  await expect(page.getByRole("heading", { level: 1, name: /^csv-dashboard-[0-9a-f]{4}$/ })).toBeVisible();
});
