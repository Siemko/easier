import type { APIRequestContext, Page } from "@playwright/test";
import { api, API_URL, type AppRef, createStaticApp, expect, expectAccessible, test } from "./fixtures.ts";

/** An agent (its own token, no browser cookies) asks to open `app` to the whole organization; returns the request's id. */
async function agentAsksToOpenToOrg(page: Page, request: APIRequestContext, app: AppRef): Promise<string> {
  const { token } = await api<{ token: string }>(page, "/v1/auth/agent-tokens", { method: "POST", body: { expires_in_days: 7 } });
  const res = await request.put(`${API_URL}/v1/apps/${app.id}/shares`, {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    data: { visibility: "org" },
  });
  expect(await res.json()).toMatchObject({ status: "approval_required" });
  const { approvals } = await api<{ approvals: { id: string; app_id: string }[] }>(page, "/v1/approvals");
  return approvals.find((a) => a.app_id === app.id)!.id;
}

test("an agent's share request is approved from the approval email link", async ({ page, request }) => {
  const app = await createStaticApp(page, "agent-widen");
  const { token } = await api<{ token: string }>(page, "/v1/auth/agent-tokens", {
    method: "POST",
    body: { expires_in_days: 7 },
  });
  // The agent call carries only its bearer token (the `request` fixture has no browser cookies).
  const res = await request.put(`${API_URL}/v1/apps/${app.id}/shares`, {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    data: { visibility: "org" },
  });
  expect(await res.json()).toMatchObject({ status: "approval_required" });
  const { approvals } = await api<{ approvals: { id: string }[] }>(page, "/v1/approvals");
  expect(approvals).toHaveLength(1);

  await page.goto("/apps");
  await expect(page.getByText("1 request waiting for you")).toBeVisible();
  await expect(page.getByRole("link", { name: /Approvals 1 pending/ })).toBeVisible();

  await page.goto(`/?approve=${approvals[0]!.id}`);
  await expect(page).toHaveURL(new RegExp(`/approvals\\?approve=${approvals[0]!.id}$`));
  const item = page.getByRole("listitem").filter({ hasText: app.slug });
  await expect(item).toHaveAttribute("aria-current", "true");
  await expect(item).toContainText("everyone in your organization");
  await expectAccessible(page);

  // The buttons say what they act on.
  const approve = item.getByRole("button", { name: `Approve opening ${app.slug} to everyone in your organization` });
  await expect(item.getByRole("button", { name: `Deny opening ${app.slug} to everyone in your organization` })).toBeVisible();
  await approve.click();
  await expect(page.getByRole("heading", { name: "You're all caught up" })).toBeVisible();
  // The request left the list: focus goes to the page heading, not <body>.
  await expect(page.getByRole("heading", { level: 1, name: "Approvals" })).toBeFocused();
  await page.goto(`/apps/${app.id}`);
  await expect(page.getByText("Anyone at acme.com").first()).toBeVisible();
});

test("denying an agent's share request leaves the app as it was", async ({ page, request }) => {
  const app = await createStaticApp(page, "agent-denied");
  const id = await agentAsksToOpenToOrg(page, request, app);
  await page.goto(`/approvals?approve=${id}`);
  const item = page.getByRole("listitem").filter({ hasText: app.slug });
  await expect(item).toHaveAttribute("aria-current", "true");

  const decided = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith(`/v1/approvals/${id}/decide`));
  await item.getByRole("button", { name: `Deny opening ${app.slug} to everyone in your organization` }).click();
  expect((await decided).postDataJSON()).toMatchObject({ decision: "denied" });
  await expect(page.getByRole("status").filter({ hasText: `Denied: widen ${app.slug} to your organization` })).toBeVisible();
  await expect(page.getByRole("heading", { name: "You're all caught up" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "Approvals" })).toBeFocused();
  await expect(page.getByRole("link", { name: /Approvals 1 pending/ })).toHaveCount(0);

  // Nothing changed: the app is still restricted, and the request is gone.
  expect((await api<{ app: { visibility: string } }>(page, `/v1/apps/${app.id}/status`)).app.visibility).toBe("restricted");
  expect((await api<{ approvals: unknown[] }>(page, "/v1/approvals")).approvals).toEqual([]);
  await page.goto(`/apps/${app.id}`);
  await expect(page.getByText("Only you").first()).toBeVisible();
});

test("copying says so when the browser can't or won't copy", async ({ page }) => {
  const app = await createStaticApp(page, "copy-refused");
  // The browser refuses (permission denied).
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new DOMException("Write permission denied.", "NotAllowedError")) },
    });
  });
  await page.goto(`/apps/${app.id}`);
  await page.getByRole("button", { name: "Share" }).click();
  const dialog = page.getByRole("dialog", { name: `Share “${app.slug}”` });
  await dialog.getByRole("button", { name: "Copy link" }).click();
  await expect(dialog.getByRole("button", { name: "Not copied" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Could not copy link" })).toContainText("Select the text");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // No clipboard at all (as on a plain-http page): the row menu's Copy link says so too.
  await page.goto("/apps");
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
  await page.getByRole("button", { name: `More actions for ${app.slug}` }).click();
  await page.getByRole("menuitem", { name: "Copy link" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Could not copy link" })).toBeVisible();
});

test("connectors: validated create dialog, then the connector is listed", async ({ page }) => {
  await page.goto("/connectors");
  await expect(page.getByRole("heading", { level: 1, name: "Connectors" })).toBeVisible();
  await expectAccessible(page);

  await page.getByRole("button", { name: "New connector" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New connector" });
  // Closing returns focus to the button that opened it.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: "New connector" }).first()).toBeFocused();
  await page.getByRole("button", { name: "New connector" }).first().click();
  await dialog.getByRole("button", { name: "Save connector" }).click();
  await expect(dialog.getByLabel("Name")).toHaveAttribute("aria-invalid", "true");
  await expect(dialog.getByLabel("Upstream URL")).toHaveAttribute("aria-invalid", "true");
  await expectAccessible(page);

  const name = `gh-${Date.now().toString(36)}`;
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByLabel("Upstream URL").fill("https://api.github.com");
  await dialog.getByLabel("Allowed path prefixes").fill("/repos/");
  await dialog.getByRole("button", { name: "Save connector" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("heading", { level: 2, name })).toBeVisible();
});

test("connectors coming soon (the hosted cloud): no list and nothing to create, the request form stays", async ({ page }) => {
  // What a production control plane answers while connectors are off (routes/connectors.ts, connectorsAvailable).
  await page.route("**/v1/connectors", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    await route.fulfill({
      json: { env_id: "hosted", available: false, message: "Connectors are coming soon", connectors: [] },
    });
  });
  await page.goto("/connectors");
  await expect(page.getByRole("heading", { level: 1, name: "Connectors" })).toBeVisible();
  await expect(page.getByText("Connectors are coming soon")).toBeVisible();
  await expect(page.getByRole("button", { name: "New connector" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send request" })).toBeVisible();
  await expectAccessible(page);
});

test("AWS environments and the connect dialog are accessible", async ({ page }) => {
  await page.goto("/environments");
  await expect(page.getByRole("heading", { level: 1, name: "AWS environments" })).toBeVisible();
  await expectAccessible(page);
  await page.getByRole("button", { name: "Connect AWS account" }).click();
  const dialog = page.getByRole("dialog", { name: "Connect an AWS account" });
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByLabel("Environment name")).toHaveAttribute("aria-invalid", "true");
  await expectAccessible(page);
});

test("tokens: a new agent token is shown once, and revoking everything asks first", async ({ page }) => {
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expectAccessible(page);

  await page.getByRole("button", { name: "Create agent token" }).click();
  const reveal = page.getByRole("dialog", { name: "Your agent token" });
  await expect(reveal.getByLabel("Token", { exact: true })).toContainText(/^eas_/);
  await expectAccessible(page);
  await reveal.getByRole("button", { name: "I've copied it" }).click();
  await expect(page.getByRole("table", { name: "Active sessions and tokens" }).getByText("Agent")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create agent token" })).toBeFocused();

  await page.getByRole("button", { name: "Revoke everything…" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Revoke everything?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toBeHidden();
  await expect(page.getByRole("button", { name: "Revoke everything…" })).toBeFocused();
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
});

test("shared-with-me lists a teammate's app", async ({ page, browser, user }) => {
  // A teammate (own browser context) shares an app with this test's user.
  const teammate = await browser.newPage();
  await api(teammate, "/v1/auth/login", { method: "POST", body: { email: `owner-${user.email}` } });
  const app = await createStaticApp(teammate, "teammate-tool");
  await api(teammate, `/v1/apps/${app.id}/shares`, { method: "PUT", body: { grant: { email: user.email, role: "user" } } });
  await teammate.close();

  await page.goto("/shared");
  await expect(page.getByRole("link", { name: app.slug, exact: true })).toBeVisible();
  await expectAccessible(page);
  await page.getByRole("link", { name: app.slug, exact: true }).click();
  // Users (not editors) see the overview only, without management tabs.
  await expect(page.getByRole("heading", { level: 1, name: app.slug })).toBeVisible();
  await expect(page.getByRole("tablist")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Share" })).toHaveCount(0);
});

test("signing out returns to the landing page; a deep link opened signed out survives sign-in", async ({ page, user }) => {
  await page.goto("/apps");
  await page.getByRole("button", { name: /Account menu/ }).click();
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expect(page.locator(".lp")).toBeVisible();
  await expect(page).toHaveURL(/\/$/);

  await page.goto("/settings");
  await expect(page.locator(".lp")).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  await api(page, "/v1/auth/login", { method: "POST", body: { email: user.email } });
  // The magic link returns to `/`; the dashboard continues to where the user was going.
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
});

test("an approval email link opened signed out opens that request after sign-in", async ({ page, request, user }) => {
  const app = await createStaticApp(page, "after-login");
  const { token } = await api<{ token: string }>(page, "/v1/auth/agent-tokens", {
    method: "POST",
    body: { expires_in_days: 7 },
  });
  await request.put(`${API_URL}/v1/apps/${app.id}/shares`, {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    data: { visibility: "org" },
  });
  const { approvals } = await api<{ approvals: { id: string }[] }>(page, "/v1/approvals");
  const id = approvals[0]!.id;

  await page.context().clearCookies();
  await page.goto(`/?approve=${id}`);
  await expect(page.locator(".lp")).toBeVisible();
  // Remembered for after sign-in; the landing page's own URL is clean.
  await expect(page).toHaveURL(/\/$/);
  await api(page, "/v1/auth/login", { method: "POST", body: { email: user.email } });
  await page.goto("/");
  await expect(page).toHaveURL(new RegExp(`/approvals\\?approve=${id}$`));
  await expect(page.getByRole("listitem").filter({ hasText: app.slug })).toHaveAttribute("aria-current", "true");
});
