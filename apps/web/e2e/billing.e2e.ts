import type { Page } from "@playwright/test";
import { expect, expectAccessible, test, uniqueSlug } from "./fixtures.ts";

/**
 * The dev control plane runs without billing (no EASIER_POLAR), so the plan and subscription are the test's: the usage
 * answer is patched (the real response's CORS headers, the test's plan and `billing`), checkout and the billing portal
 * answer with a Polar URL, and Polar's pages are the test's too.
 */
const POLAR = "https://sandbox.polar.test";

async function withBilling(page: Page) {
  const state = {
    plan: { id: "free", name: "Free" },
    billing: {
      enabled: true,
      status: "",
      period_end: null as string | null,
      cancel_at_period_end: false,
      grace_until: null as string | null,
      interval: "",
      customer: false,
      intervals: ["month", "year"],
      // Pro's limits as the API sends them (PLANS.pro).
      pro: {
        name: "Pro",
        limits: {
          active_apps: 100,
          deploys_per_day: 200,
          build_minutes_per_month: 3000,
          storage_bytes: 20 * 1024 ** 3,
          public_apps: 100,
          awake_containers: 10,
          previews: 20,
          always_on_apps: 1,
        },
      },
    },
  };
  const requests: Array<{ path: string; body: unknown }> = [];
  const usage = { calls: 0 };
  await page.route("**/v1/me/usage", async (route) => {
    usage.calls++;
    const response = await route.fetch();
    const body = (await response.json()) as Record<string, unknown>;
    // The API offers the upgrade on Free, and on Pro whose subscription ended (its grace period).
    const free = state.plan.id === "free" || state.billing.status === "ended";
    await route.fulfill({
      response,
      json: {
        ...body,
        plan: state.plan,
        billing: state.billing,
        ...(free
          ? { upgrade_url: "http://localhost:3100/settings#plan", upgrade_plan: "pro" }
          : { upgrade_url: "https://github.com/Siemko/easier/issues/new?template=limit-increase.yml", upgrade_plan: undefined }),
      },
    });
  });
  for (const path of ["/v1/billing/checkout", "/v1/billing/portal"]) {
    await page.route(`**${path}`, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      requests.push({ path, body: route.request().postDataJSON() });
      // The real response's CORS headers (the dev control plane answers 404 billing_off), the test's answer.
      const response = await route.fetch();
      await route.fulfill({
        response,
        status: 200,
        json: { url: path.endsWith("checkout") ? `${POLAR}/checkout/test` : `${POLAR}/portal/test` },
      });
    });
  }
  await page.route(`${POLAR}/**`, (route) =>
    route.fulfill({ contentType: "text/html", body: `<!doctype html><title>Polar</title><h1>Polar ${new URL(route.request().url()).pathname}</h1>` }),
  );
  return { state, requests, usage };
}

const planCard = (page: Page) => page.locator("section#plan");

test("Free with billing on: Settings offers Pro (monthly and yearly) and sends the person to Polar's checkout", async ({ page }) => {
  const { requests } = await withBilling(page);
  await page.goto("/settings");
  const card = planCard(page);
  await expect(card).toContainText("You're on the Free plan.");
  await expect(card).toContainText("Pro: $12 a month");
  // The limits come from the API's plan data; one VAT wording.
  await expect(card).toContainText("100 apps, 200 deploys a day, 3,000 build minutes, 20 GB, 100 public apps and one always-on app.");
  await expect(card).toContainText("VAT may be added at checkout depending on your country.");
  await expect(card.getByRole("meter", { name: "Always-on apps" })).toHaveAttribute("aria-valuetext", "0 of 0");
  await expect(card.getByText("Limit reached.")).toHaveCount(0);
  // The upgrade replaces the "Request a higher limit" link on Free.
  await expect(card.getByRole("link", { name: "Request a higher limit" })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Upgrade yearly ($120 a year)" })).toBeVisible();
  await expectAccessible(page);

  await card.getByRole("button", { name: "Upgrade to Pro" }).click();
  await expect(page).toHaveURL(`${POLAR}/checkout/test`);
  expect(requests).toEqual([{ path: "/v1/billing/checkout", body: { interval: "month" } }]);
});

test("back from checkout: the card waits for Polar's confirmation, then shows Pro, its renewal and Manage billing", async ({ page }) => {
  const { state, requests } = await withBilling(page);
  await page.goto("/settings?checkout=success#plan");
  const card = planCard(page);
  await expect(card.getByText("Thanks for upgrading")).toBeVisible();
  // While it waits, no second checkout can be started.
  await expect(card.getByRole("button", { name: "Upgrade to Pro" })).toBeDisabled();
  await expect(card.getByRole("button", { name: "Upgrade yearly" })).toBeDisabled();
  await expectAccessible(page);

  // The webhook arrived: the next check shows Pro.
  state.plan = { id: "pro", name: "Pro" };
  state.billing = { ...state.billing, status: "active", period_end: "2027-01-14T12:00:00.000Z", interval: "month" };
  await expect(card).toContainText("You're on the Pro plan.", { timeout: 15_000 });
  await expect(card).toContainText("Billed monthly; renews on");
  await expect(card.getByText("Thanks for upgrading")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Upgrade to Pro" })).toHaveCount(0);
  await expect(card.getByRole("link", { name: "Request a higher limit" })).toBeVisible();
  await expectAccessible(page);

  await card.getByRole("button", { name: "Manage billing" }).click();
  await expect(page).toHaveURL(`${POLAR}/portal/test`);
  expect(requests.map((r) => r.path)).toEqual(["/v1/billing/portal"]);
});

test("a failed payment: the card says until when Pro limits stay and how to fix it", async ({ page }) => {
  const { state } = await withBilling(page);
  state.plan = { id: "pro", name: "Pro" };
  state.billing = {
    ...state.billing,
    status: "past_due",
    period_end: "2027-01-14T12:00:00.000Z",
    grace_until: "2027-01-21T12:00:00.000Z",
    interval: "month",
  };
  await page.goto("/settings");
  const card = planCard(page);
  await expect(card).toContainText("A payment failed. Pro limits stay until");
  await expect(card.getByText("A payment failed", { exact: true })).toBeVisible();
  await expect(card).toContainText("If it isn't paid by January 21, 2027, Free limits apply");
  await expect(card.getByRole("button", { name: "Update payment method" })).toBeVisible();
  await expect(card.getByRole("button", { name: "Manage billing" })).toHaveCount(0);
  await expectAccessible(page);
});

test("canceled and ended, still in the grace period: the card offers Pro again", async ({ page }) => {
  const { state, requests } = await withBilling(page);
  state.plan = { id: "pro", name: "Pro" };
  state.billing = { ...state.billing, status: "ended", grace_until: "2027-01-21T12:00:00.000Z", interval: "month" };
  await page.goto("/settings");
  const card = planCard(page);
  await expect(card).toContainText("Your subscription ended. Pro limits stay until");
  await expect(card.getByRole("button", { name: "Manage billing" })).toBeVisible();
  await expectAccessible(page);
  await card.getByRole("button", { name: "Upgrade to Pro" }).click();
  await expect(page).toHaveURL(`${POLAR}/checkout/test`);
  expect(requests).toEqual([{ path: "/v1/billing/checkout", body: { interval: "month" } }]);
});

test("a deploy refused by a plan limit offers the upgrade next to the form", async ({ page }) => {
  await withBilling(page);
  const message =
    "You have 10 of 10 active apps on the Free plan. Delete an app you no longer need first. Pro has higher limits: upgrade in Settings, http://localhost:3100/settings#plan";
  await page.route("**/v1/apps", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch();
    await route.fulfill({
      response,
      status: 402,
      json: {
        error: "quota_exceeded",
        limit: "active_apps",
        used: 10,
        max: 10,
        plan: "free",
        message,
        upgrade_url: "http://localhost:3100/settings#plan",
        upgrade_plan: "pro",
      },
    });
  });
  await page.goto("/apps");
  // The first-run checklist out of the way: with it on the page, closing the dialog after a failed deploy leaves the
  // dashboard aria-hidden (a bug of main's checklist, whatever the failure; not billing's).
  await page.getByRole("button", { name: "Dismiss the checklist" }).click();
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "Starter" }).click();
  const slug = uniqueSlug("over-limit");
  await dialog.getByLabel("App name").fill(slug);
  await dialog.getByRole("button", { name: "Deploy" }).click();
  const problem = dialog.getByRole("alert");
  await expect(problem).toContainText(message);
  const upgrade = problem.getByRole("link", { name: "Upgrade to Pro" });
  await expect(upgrade).toHaveAttribute("href", "/settings#plan");
  await expectAccessible(page);
  await upgrade.click();
  await expect(page).toHaveURL(/\/settings#plan$/);
  await expect(dialog).toHaveCount(0);
  await expect(planCard(page).getByRole("button", { name: "Upgrade to Pro" })).toBeVisible();
});

test("back from a re-upgrade in the grace period: still Pro meanwhile, the card keeps checking with the buttons disabled", async ({ page }) => {
  const { state, usage } = await withBilling(page);
  // Ended, in its grace period (already on Pro): the plan alone can't tell the webhook landed.
  state.plan = { id: "pro", name: "Pro" };
  state.billing = { ...state.billing, status: "ended", grace_until: "2027-01-21T12:00:00.000Z", interval: "month", customer: true };
  await page.goto("/settings?checkout=success#plan");
  const card = planCard(page);
  await expect(card.getByText("Thanks for upgrading")).toBeVisible();
  await expect(card.getByRole("button", { name: "Upgrade to Pro" })).toBeDisabled();
  // Two more checks (every 3 seconds) and the buttons still disabled: the poll didn't stop on "Pro".
  const before = usage.calls;
  await expect.poll(() => usage.calls, { timeout: 15_000 }).toBeGreaterThanOrEqual(before + 2);
  await expect(card.getByRole("button", { name: "Upgrade to Pro" })).toBeDisabled();
  await expect(card.getByRole("button", { name: "Upgrade yearly" })).toBeDisabled();
  await expectAccessible(page);

  // The webhook arrived: active again, no upgrade offered, nothing more to wait for.
  state.billing = { ...state.billing, status: "active", grace_until: null, period_end: "2027-02-14T12:00:00.000Z" };
  await expect(card).toContainText("Billed monthly; renews on", { timeout: 15_000 });
  await expect(card.getByText("Thanks for upgrading")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Upgrade to Pro" })).toHaveCount(0);
  const settled = usage.calls;
  await page.waitForTimeout(4_000);
  expect(usage.calls).toBe(settled);
});

test("an incomplete subscription (its payment to fix): Settings offers the billing portal", async ({ page }) => {
  const { state, requests } = await withBilling(page);
  // Still Free (it never gave Pro), but a Polar customer of ours: checkout refers to the portal, so it's offered.
  state.billing = { ...state.billing, status: "", customer: true };
  await page.goto("/settings");
  const card = planCard(page);
  await expect(card).toContainText("You're on the Free plan.");
  await expect(card.getByRole("button", { name: "Manage billing" })).toBeVisible();
  await expectAccessible(page);
  await card.getByRole("button", { name: "Manage billing" }).click();
  await expect(page).toHaveURL(`${POLAR}/portal/test`);
  expect(requests.map((r) => r.path)).toEqual(["/v1/billing/portal"]);
});
