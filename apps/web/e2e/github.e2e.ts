import { API_URL, createStaticApp, expect, expectAccessible, test } from "./fixtures.ts";

/**
 * The GitHub cards (GithubPanel.tsx). The e2e control plane has no GitHub App, so its GitHub answers are stubbed: what
 * an API with `EASIER_GITHUB_APP` answers for a connected person.
 */
const connected = {
  enabled: true,
  install_url: "https://github.com/apps/easier/installations/new",
  connect_url: `${API_URL}/github/connect`,
  connection: { login: "octo", connected_at: "2026-12-01T00:00:00.000Z" },
  repositories: [
    { id: 11, full_name: "acme/site", private: true, default_branch: "main" },
    { id: 12, full_name: "acme/docs", private: false, default_branch: "trunk" },
  ],
};

test("without the GitHub App, Settings shows no GitHub card", async ({ page }) => {
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Plan and usage" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "GitHub" })).toHaveCount(0);
});

test("Settings connects GitHub with a form post to the API, and lists the repositories", async ({ page }) => {
  await page.route("**/v1/github", (route) => route.fulfill({ json: { ...connected, connection: null, repositories: [] } }));
  await page.goto("/settings?github=connected");
  await expect(page.locator(".ui-toast").filter({ hasText: "GitHub connected" })).toBeVisible();
  await expect(page).toHaveURL(/\/settings$/);
  const card = page.locator("section", { has: page.getByRole("heading", { name: "GitHub" }) });
  const button = card.getByRole("button", { name: "Connect GitHub" });
  await expect(button).toBeVisible();
  await expect(card.locator("form")).toHaveAttribute("action", `${API_URL}/github/connect`);
  await expect(card.locator("form")).toHaveAttribute("method", "post");
  await expectAccessible(page);

  await page.unroute("**/v1/github");
  await page.route("**/v1/github", (route) => route.fulfill({ json: connected }));
  await page.reload();
  await expect(card).toContainText("Connected as @octo");
  await expect(card.getByRole("listitem")).toHaveText([/acme\/site\s*Private/, /acme\/docs/]);
  await expect(card.getByRole("link", { name: "Install or choose repositories" })).toHaveAttribute("href", connected.install_url);
  await expectAccessible(page);
});

test("an app links to a repository and branch from its Settings tab", async ({ page }) => {
  const app = await createStaticApp(page, "gh-link");
  let linked: { repository_id: number; full_name: string; branch: string; linked_at: string } | null = null;
  const sent: unknown[] = [];
  await page.route("**/v1/github", (route) => route.fulfill({ json: connected }));
  await page.route(`**/v1/apps/${app.id}/github`, async (route) => {
    const method = route.request().method();
    if (method === "PUT") {
      const body = route.request().postDataJSON() as { repository_id: number; branch: string };
      sent.push(body);
      linked = { repository_id: body.repository_id, full_name: "acme/docs", branch: body.branch, linked_at: "2026-12-01T00:00:00Z" };
      return route.fulfill({ status: 202, json: { link: linked, queued: 1 } });
    }
    if (method === "DELETE") {
      linked = null;
      return route.fulfill({ json: { ok: true, unlinked: true } });
    }
    return route.fulfill({ json: { enabled: true, link: linked } });
  });
  await page.goto(`/apps/${app.id}?tab=settings`);
  const card = page.locator("section", { has: page.getByRole("heading", { name: "Deploy from GitHub" }) });
  await card.getByLabel("Repository").selectOption({ label: "acme/docs" });
  await expect(card.getByLabel("Branch")).toHaveValue("trunk");
  await expectAccessible(page);
  await card.getByRole("button", { name: "Link and deploy" }).click();
  await expect(card).toContainText("Deploys from acme/docs, branch trunk");
  expect(sent).toEqual([{ repository_id: 12, branch: "trunk" }]);
  await card.getByRole("button", { name: "Stop deploying from GitHub" }).click();
  await expect(card.getByRole("button", { name: "Link and deploy" })).toBeVisible();
});
