import { api, createStaticApp, expect, expectAccessible, test, uniqueSlug } from "./fixtures.ts";

test("Settings shows the plan and each limit's usage in plain language", async ({ page }) => {
  await createStaticApp(page, "usage-one");
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  const plan = page.locator("section#plan");
  await expect(plan.getByRole("heading", { name: "Your plan" })).toBeVisible();
  await expect(plan).toContainText("You're on the Free plan.");
  const card = page.locator("section", { has: page.getByRole("heading", { name: "Usage", exact: true }) });
  await expect(card.getByRole("meter", { name: "Active apps" })).toHaveAttribute("aria-valuetext", "1 of 10");
  await expect(card.getByRole("meter", { name: "Deploys in the last 24 hours" })).toHaveAttribute("aria-valuetext", "1 of 50");
  await expect(card.getByRole("meter", { name: "Build minutes this month" })).toHaveAttribute("aria-valuetext", "0 min of 300 min");
  await expect(card.getByRole("meter", { name: "Database apps awake at once" })).toHaveAttribute("aria-valuetext", "0 of 3");
  await expect(card.getByRole("meter", { name: "Open pull request previews" })).toHaveAttribute("aria-valuetext", "0 of 5");
  await expect(plan.getByRole("link", { name: "Request a higher limit" })).toHaveAttribute(
    "href",
    "https://github.com/Siemko/easier/issues/new?template=limit-increase.yml",
  );
  await expect(card.getByRole("meter", { name: "Storage", exact: true })).toHaveAttribute("aria-valuetext", /KB of 1 GB$/);
  await expect(card.getByText("Limit reached.")).toHaveCount(0);
  await expectAccessible(page);

  // What a limit counts is behind its ⓘ: opened from the keyboard, closed with Escape, focus kept on the button.
  const about = card.getByRole("button", { name: "About Active apps" });
  await about.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Pull request previews don't count here; they have their own limit.")).toBeVisible();
  await expectAccessible(page);
  await page.keyboard.press("Escape");
  await expect(page.getByText("Pull request previews don't count here; they have their own limit.")).toHaveCount(0);
  await expect(about).toBeFocused();
});

test("a deploy over a plan limit says which limit and what to do; Settings shows it reached", async ({ page }) => {
  // The free plan's 10 active apps, created through the API.
  for (let i = 0; i < 10; i++) {
    await api(page, "/v1/apps", { method: "POST", body: { name: uniqueSlug(`filler-${i}`) } });
  }
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "Starter" }).click();
  const slug = uniqueSlug("one-too-many");
  await dialog.getByLabel("App name").fill(slug);
  await dialog.getByRole("button", { name: "Deploy" }).click();
  // Said next to the form, in plain words, with the server's explanation of which limit and what to do.
  const problem = dialog.getByRole("alert");
  await expect(problem).toContainText("You've reached a limit of your plan");
  await expect(problem).toContainText("You have 10 of 10 active apps on the Free plan. Delete an app you no longer need first.");
  await expectAccessible(page);

  await page.goto("/settings");
  const card = page.locator("section", { has: page.getByRole("heading", { name: "Usage", exact: true }) });
  await expect(card.getByRole("meter", { name: "Active apps" })).toHaveAttribute("aria-valuetext", "10 of 10");
  await expect(card).toContainText("Limit reached. Delete an app you no longer need to create another.");
  await expectAccessible(page);
});
