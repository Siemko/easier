import type { Page } from "@playwright/test";
import { API_URL, createStaticApp, expect, expectAccessible, test, uniqueSlug } from "./fixtures.ts";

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

/**
 * Creating an app from a connected repository: the New app dialog (and Settings → GitHub, which opens it) creates the
 * app through the real control plane, and links it with `PUT /v1/apps/:id/github`, which is stubbed (the e2e control
 * plane has no GitHub App) and records what it was sent.
 */
interface LinkStub {
  readonly puts: { id: string; body: { repository_id: number; branch: string } }[];
  readonly creates: string[];
  /** Answers the next PUTs with these statuses/bodies before succeeding. */
  failWith: { status: number; json: Record<string, unknown> }[];
  /** The `queued` the next successful PUTs answer with (1 when empty): 0 is a branch with nothing to deploy. */
  queued: number[];
}

async function stubGithub(page: Page, state: object = connected): Promise<LinkStub> {
  const stub: LinkStub = { puts: [], creates: [], failWith: [], queued: [] };
  const links = new Map<string, unknown>();
  await page.route("**/v1/github", (route) => route.fulfill({ json: state }));
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/v1/apps") stub.creates.push(req.postData() ?? "");
  });
  await page.route("**/v1/apps/*/github", async (route) => {
    const id = new URL(route.request().url()).pathname.split("/")[3]!;
    const method = route.request().method();
    if (method === "PUT") {
      const failure = stub.failWith.shift();
      if (failure) return route.fulfill(failure);
      const body = route.request().postDataJSON() as { repository_id: number; branch: string };
      stub.puts.push({ id, body });
      const repo = connected.repositories.find((r) => r.id === body.repository_id)!;
      const link = { repository_id: repo.id, full_name: repo.full_name, branch: body.branch, linked_at: "2026-12-01T00:00:00Z" };
      links.set(id, link);
      return route.fulfill({ status: 202, json: { link, queued: stub.queued.shift() ?? 1 } });
    }
    if (method === "GET") return route.fulfill({ json: { enabled: true, link: links.get(id) ?? null } });
    return route.continue();
  });
  return stub;
}

test("New app creates an app from a connected repository, links it, and opens it deploying", async ({ page }) => {
  const stub = await stubGithub(page);
  const slug = uniqueSlug("from-repo");
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();

  const repos = dialog.getByRole("radio");
  await expect(repos).toHaveCount(2);
  await expect(dialog.getByRole("group", { name: "Repository" })).toContainText("acme/site");
  await expect(dialog.getByRole("group", { name: "Repository" })).toContainText("Private");
  await expect(dialog).toContainText("can't deploy here yet");
  // Search narrows the list; Enter in it doesn't submit the form.
  await dialog.getByLabel("Search your repositories").fill("DOC");
  await expect(repos).toHaveCount(1);
  await dialog.getByLabel("Search your repositories").press("Enter");
  expect(stub.creates).toEqual([]);
  await dialog.getByLabel("Search your repositories").fill("");
  await expect(repos).toHaveCount(2);
  // The list is a radio group: arrow keys move the choice.
  await repos.first().focus();
  await page.keyboard.press("ArrowDown");
  await expect(repos.nth(1)).toBeChecked();

  await dialog.getByText("acme/docs", { exact: true }).click();
  await expect(dialog.getByLabel("Branch")).toHaveValue("trunk");
  await expect(dialog.getByLabel("App name")).toHaveValue("docs");
  await dialog.getByLabel("App name").fill(slug);
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Create and deploy" }).click();

  await expect(page).toHaveURL(/\/apps\/[^/?]+$/);
  const id = new URL(page.url()).pathname.split("/").pop()!;
  expect(stub.creates).toHaveLength(1);
  expect(stub.puts).toEqual([{ id, body: { repository_id: 12, branch: "trunk" } }]);
  // The app opens showing its link, and that its first deploy is on its way.
  await expect(page.getByRole("heading", { name: slug })).toBeVisible();
  const notice = page.getByRole("status").filter({ hasText: "Deploying from GitHub" });
  await expect(notice).toContainText("trunk");
  await expect(notice).toContainText("acme/docs");
  await expectAccessible(page);

  // Once nothing is expected (a reload; the stub never makes a release), the page doesn't keep promising a deploy.
  await page.reload();
  const idle = page.getByRole("status").filter({ hasText: "Nothing deployed from GitHub yet" });
  await expect(idle).toContainText("Otherwise push a commit to");
  await expect(page.getByText("Deploying the latest commit")).toHaveCount(0);
});

test("where builds run on Easier, the GitHub tab says a build script is built first; elsewhere it says such a repository can't deploy", async ({ page }) => {
  await stubGithub(page, { ...connected, static_builds: true });
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await expect(dialog.getByRole("radio")).toHaveCount(2);
  await expect(dialog).toContainText("is built on Easier first");
  await expect(dialog).toContainText("build = false");
  await expect(dialog).not.toContainText("can't deploy");
  await expectAccessible(page);

  // Without builds (an owner it isn't rolled out to, or an environment without them) the same repository is refused.
  await page.unroute("**/v1/github");
  await page.route("**/v1/github", (route) => route.fulfill({ json: { ...connected, static_builds: false } }));
  await page.reload();
  await page.getByRole("button", { name: "New app" }).first().click();
  const again = page.getByRole("dialog", { name: "New app" });
  await again.getByRole("tab", { name: "GitHub" }).click();
  await expect(again).toContainText("can't deploy here yet");
  await expect(again).not.toContainText("is built on Easier first");
});

test("Settings → GitHub has a Create app button per repository that opens New app with it chosen", async ({ page }) => {
  const stub = await stubGithub(page);
  const slug = uniqueSlug("from-settings");
  await page.goto("/settings");
  const card = page.locator("section", { has: page.getByRole("heading", { name: "GitHub" }) });
  await expect(card.getByRole("listitem")).toHaveCount(2);
  await card.getByRole("button", { name: "Create app from acme/site" }).click();

  const dialog = page.getByRole("dialog", { name: "New app" });
  await expect(dialog.getByRole("tab", { name: "GitHub" })).toHaveAttribute("aria-selected", "true");
  await expect(dialog.getByRole("radio", { name: /acme\/site/ })).toBeChecked();
  await expect(dialog.getByLabel("Branch")).toHaveValue("main");
  await expect(dialog.getByLabel("App name")).toHaveValue("site");
  await dialog.getByLabel("App name").fill(slug);
  await dialog.getByRole("button", { name: "Create and deploy" }).click();

  await expect(page).toHaveURL(/\/apps\/[^/?]+$/);
  expect(stub.puts).toHaveLength(1);
  expect(stub.puts[0]!.body).toEqual({ repository_id: 11, branch: "main" });
  await expect(page.getByRole("status").filter({ hasText: "Deploying from GitHub" })).toContainText("acme/site");

  // Opened afresh, New app doesn't keep the repository chosen from Settings.
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  await expect(page.getByRole("dialog", { name: "New app" }).getByRole("tab", { name: "Upload" })).toHaveAttribute("aria-selected", "true");
});

test("a link that fails keeps the empty app, says why, and a retry links it without creating another", async ({ page }) => {
  const stub = await stubGithub(page);
  stub.failWith.push({
    status: 403,
    json: { error: "github_access_lost", message: "Can't link: you only have read access to acme/site." },
  });
  const slug = uniqueSlug("no-write");
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await dialog.getByText("acme/site", { exact: true }).click();
  await dialog.getByLabel("App name").fill(slug);
  await dialog.getByRole("button", { name: "Create and deploy" }).click();

  const problem = dialog.getByRole("alert");
  await expect(problem).toContainText("You need write access to that repository");
  await expect(problem).toContainText("only have read access");
  await expect(problem).toContainText(`The app ${slug} was created without a repository`);
  await expect(dialog).toBeVisible();
  await expectAccessible(page);
  expect(stub.creates).toHaveLength(1);
  // The app exists (empty), and was not deleted.
  const apps = (await page.request.get(`${API_URL}/v1/apps`)).json();
  expect(((await apps) as { apps: { slug: string }[] }).apps.map((a) => a.slug)).toContain(slug);

  await dialog.getByRole("button", { name: "Create and deploy" }).click();
  await expect(page).toHaveURL(/\/apps\/[^/?]+$/);
  expect(stub.creates).toHaveLength(1);
  expect(stub.puts).toHaveLength(1);
});

test("a name that is already one of your apps isn't linked over", async ({ page }) => {
  const stub = await stubGithub(page);
  const existing = await createStaticApp(page, "already-mine");
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await dialog.getByText("acme/site", { exact: true }).click();
  await dialog.getByLabel("App name").fill(existing.slug);
  await dialog.getByRole("button", { name: "Create and deploy" }).click();
  await expect(dialog).toContainText("One of your apps, or one shared with you, already has that name");
  await expect(dialog).toContainText("empty app a previous try created");
  expect(stub.puts).toEqual([]);
});

test("a branch that doesn't exist (queued 0) keeps the dialog open, and correcting it links the same app", async ({ page }) => {
  const stub = await stubGithub(page);
  stub.queued.push(0);
  const slug = uniqueSlug("typo-branch");
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await dialog.getByText("acme/docs", { exact: true }).click();
  await dialog.getByLabel("App name").fill(slug);
  await dialog.getByLabel("Branch").fill("tunk");
  await dialog.getByRole("button", { name: "Create and deploy" }).click();

  await expect(dialog.getByLabel("Branch")).toHaveAttribute("aria-invalid", "true");
  await expect(dialog).toContainText("“tunk” doesn't exist on GitHub or has no commits");
  await expect(dialog).toContainText("The app is linked to the repository but nothing was deployed");
  await expect(page).toHaveURL(/\/apps$/);
  await expectAccessible(page);
  expect(stub.creates).toHaveLength(1);
  expect(stub.puts).toHaveLength(1);

  await dialog.getByLabel("Branch").fill("trunk");
  await dialog.getByRole("button", { name: "Create and deploy" }).click();
  await expect(page).toHaveURL(/\/apps\/[^/?]+$/);
  // The same app, linked again with the corrected branch: nothing else was created.
  expect(stub.creates).toHaveLength(1);
  expect(stub.puts.map((p) => p.body.branch)).toEqual(["tunk", "trunk"]);
  expect(new Set(stub.puts.map((p) => p.id)).size).toBe(1);
  await expect(page.getByRole("status").filter({ hasText: "Deploying from GitHub" })).toContainText("trunk");
});

test("an invalid branch name is caught on the Branch field before any app is created", async ({ page }) => {
  const stub = await stubGithub(page);
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await dialog.getByText("acme/site", { exact: true }).click();
  await dialog.getByLabel("App name").fill(uniqueSlug("bad-branch"));
  await dialog.getByLabel("Branch").fill("feature..oops");
  await dialog.getByRole("button", { name: "Create and deploy" }).click();
  await expect(dialog.getByLabel("Branch")).toHaveAttribute("aria-invalid", "true");
  await expect(dialog).toContainText("That isn't a valid branch name");
  await expectAccessible(page);
  expect(stub.creates).toEqual([]);
  expect(stub.puts).toEqual([]);
});

test("the server's invalid_branch lands on the Branch field, and the app it created is kept for the retry", async ({ page }) => {
  const stub = await stubGithub(page);
  stub.failWith.push({ status: 400, json: { error: "invalid_branch" } });
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await dialog.getByText("acme/site", { exact: true }).click();
  await dialog.getByLabel("App name").fill(uniqueSlug("server-branch"));
  await dialog.getByRole("button", { name: "Create and deploy" }).click();
  await expect(dialog.getByLabel("Branch")).toHaveAttribute("aria-invalid", "true");
  await expect(dialog.getByRole("alert").filter({ hasText: "created without a repository" })).toBeVisible();
  await dialog.getByRole("button", { name: "Create and deploy" }).click();
  await expect(page).toHaveURL(/\/apps\/[^/?]+$/);
  expect(stub.creates).toHaveLength(1);
});

test("a lost answer to the link request checks the app's link instead of claiming it was created without one", async ({ page }) => {
  const stub = await stubGithub(page);
  // The request never gets an answer (here it doesn't reach the stub at all, so reading the link finds none).
  let dropped = false;
  await page.route("**/v1/apps/*/github", async (route) => {
    if (route.request().method() === "PUT" && !dropped) {
      dropped = true;
      return route.abort("connectionreset");
    }
    return route.fallback();
  });
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await dialog.getByText("acme/site", { exact: true }).click();
  await dialog.getByLabel("App name").fill(uniqueSlug("lost-answer"));
  await dialog.getByRole("button", { name: "Create and deploy" }).click();
  // The check finds no link, so nothing was linked: a safe retry onto the same app.
  await expect(dialog.getByRole("alert")).toContainText("Can't reach Easier");
  await expect(dialog.getByRole("alert")).toContainText("created without a repository");
  expect(stub.creates).toHaveLength(1);
  await dialog.getByRole("button", { name: "Create and deploy" }).click();
  await expect(page).toHaveURL(/\/apps\/[^/?]+$/);
  expect(stub.creates).toHaveLength(1);
});

test("a lost answer with the app linked to another repository says it is still linked there, and a retry never replaces that link", async ({ page }) => {
  const stub = await stubGithub(page);
  const id = { value: "" };
  // The first PUT's answer is lost, and reading the app's link then says it is linked to another repository.
  await page.route("**/v1/apps/*/github", async (route) => {
    if (route.request().method() === "PUT" && !id.value) {
      id.value = new URL(route.request().url()).pathname.split("/")[3]!;
      return route.abort("connectionreset");
    }
    if (route.request().method() === "GET" && id.value) {
      return route.fulfill({
        json: { enabled: true, link: { repository_id: 12, full_name: "acme/docs", branch: "trunk", linked_at: "2026-12-01T00:00:00Z" } },
      });
    }
    return route.fallback();
  });
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await dialog.getByText("acme/site", { exact: true }).click();
  await dialog.getByLabel("App name").fill(uniqueSlug("unknown-outcome"));
  await dialog.getByRole("button", { name: "Create and deploy" }).click();

  const problem = dialog.getByRole("alert");
  await expect(problem).toContainText("still linked to acme/docs@trunk");
  await expect(problem).not.toContainText("created without a repository");
  await expect(problem.getByRole("link", { name: "Open the app's Settings tab" })).toBeVisible();
  // Retrying with the repository that isn't the linked one never re-PUTs.
  await dialog.getByRole("button", { name: "Create and deploy" }).click();
  await expect(problem).toContainText("already linked to acme/docs");
  expect(stub.puts).toEqual([]);
  expect(stub.creates).toHaveLength(1);
});

test("the chosen repository stays visible when a search would hide it", async ({ page }) => {
  await stubGithub(page);
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await dialog.getByText("acme/site", { exact: true }).click();
  await dialog.getByLabel("Search your repositories").fill("docs");
  await expect(dialog.getByRole("radio", { name: /acme\/site/ })).toBeChecked();
  await expect(dialog.getByRole("radio", { name: /acme\/docs/ })).not.toBeChecked();
});

test("switching between the repository list and the public address moves focus into the new view", async ({ page }) => {
  await stubGithub(page);
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await dialog.getByRole("button", { name: "Deploy a public repository by its address once" }).click();
  await expect(dialog.getByLabel("Public GitHub repository")).toBeFocused();
  await dialog.getByRole("button", { name: "Choose from your repositories instead" }).click();
  await expect(dialog.getByLabel("Search your repositories")).toBeFocused();
});

test("the repository error is tied to the radio group", async ({ page }) => {
  await stubGithub(page);
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await dialog.getByLabel("App name").fill(uniqueSlug("no-repo"));
  await dialog.getByRole("button", { name: "Create and deploy" }).click();
  const group = dialog.getByRole("group", { name: "Repository" });
  await expect(group).toHaveAccessibleDescription("Choose the repository to deploy.");
});

test("without a connect link, New app doesn't offer a Connect GitHub button", async ({ page }) => {
  await page.route("**/v1/github", (route) =>
    route.fulfill({ json: { ...connected, connect_url: undefined, connection: null, repositories: [] } }),
  );
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await expect(dialog.getByLabel("Public GitHub repository")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Connect GitHub" })).toHaveCount(0);
});

test("without a GitHub connection, New app offers Connect GitHub and the public address", async ({ page }) => {
  await page.route("**/v1/github", (route) => route.fulfill({ json: { ...connected, connection: null, repositories: [] } }));
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  const connect = dialog.getByRole("button", { name: "Connect GitHub" });
  await expect(connect).toBeVisible();
  // The button submits a form outside the dialog's own (forms can't nest): a post to the API.
  const form = page.locator("form#github-connect");
  await expect(form).toHaveAttribute("action", `${API_URL}/github/connect`);
  await expect(form).toHaveAttribute("method", "post");
  expect(await connect.evaluate((b: HTMLButtonElement) => b.form?.id)).toBe("github-connect");
  await expect(dialog.getByRole("heading", { name: "Or deploy a public repository once" })).toBeVisible();
  await expect(dialog.getByLabel("Public GitHub repository")).toBeVisible();
  await expect(dialog).toContainText("can't deploy here yet");
  await expect(dialog).toContainText("Deploy the built output with Upload");
  await expectAccessible(page);
});

test("connected people can still deploy a public repository by its address once", async ({ page }) => {
  await page.route("**/v1/github", (route) => route.fulfill({ json: connected }));
  const slug = uniqueSlug("public-once");
  const deployed: unknown[] = [];
  await page.route("**/v1/apps/*/deploy-github", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    deployed.push(route.request().postDataJSON());
    await route.fulfill({ status: 200, json: { release: { id: "rel_stub", seq_num: 1 } } });
  });
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await dialog.getByRole("button", { name: "Deploy a public repository by its address once" }).click();
  await dialog.getByLabel("Public GitHub repository").fill("https://github.com/acme/open-site");
  await expect(dialog.getByLabel("App name")).toHaveValue("open-site");
  await dialog.getByLabel("App name").fill(slug);
  await dialog.getByRole("button", { name: "Deploy", exact: true }).click();
  await expect(page).toHaveURL(/\/apps\/[^/?]+$/);
  expect(deployed).toEqual([{ repo_url: "https://github.com/acme/open-site" }]);
});

test("without GitHub deploys on this Easier, the GitHub tab keeps the public address and says what a private repository needs", async ({ page }) => {
  const slug = uniqueSlug("public-only");
  const deployed: unknown[] = [];
  await page.route("**/v1/apps/*/deploy-github", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    deployed.push(route.request().postDataJSON());
    await route.fulfill({ status: 200, json: { release: { id: "rel_stub", seq_num: 1 } } });
  });
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await expect(dialog.getByLabel("Public GitHub repository")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Connect GitHub" })).toHaveCount(0);
  await expect(dialog).toContainText("For a private repository, use the CLI");
  await expect(dialog).toContainText("can't deploy here yet");
  await expectAccessible(page);
  await dialog.getByLabel("Public GitHub repository").fill("https://github.com/acme/open-site");
  await dialog.getByLabel("App name").fill(slug);
  await dialog.getByRole("button", { name: "Deploy", exact: true }).click();
  await expect(page).toHaveURL(/\/apps\/[^/?]+$/);
  expect(deployed).toEqual([{ repo_url: "https://github.com/acme/open-site" }]);
});
