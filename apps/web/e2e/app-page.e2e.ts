import { api, createStaticApp, expect, expectAccessible, nextRefresh, test, uniqueSlug } from "./fixtures.ts";

const TABS = ["Releases", "Logs", "Config & secrets", "Data", "Jobs & webhooks", "Settings"] as const;

test("every app tab is accessible, kept in the URL and reachable with arrow keys", async ({ page }) => {
  const app = await createStaticApp(page, "tabs-app");
  await page.goto(`/apps/${app.id}`);
  await expect(page.getByRole("heading", { level: 1, name: app.slug })).toBeVisible();
  await expect(page.getByText("Live release")).toBeVisible();
  await expectAccessible(page);

  for (const name of TABS) {
    const tab = page.getByRole("tab", { name: new RegExp(`^${name}`) });
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expectAccessible(page);
  }
  await expect(page).toHaveURL(/\?tab=settings$/);

  // Reloading keeps the tab; arrow keys move between tabs.
  await page.reload();
  const settings = page.getByRole("tab", { name: "Settings" });
  await expect(settings).toHaveAttribute("aria-selected", "true");
  await settings.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("tab", { name: /^Jobs/ })).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/\?tab=jobs$/);
});

test("background refreshes keep a draft secret and focus on a release's button", async ({ page }) => {
  const app = await createStaticApp(page, "draft-keeper");
  await api(page, `/v1/apps/${app.id}/deploy`, { method: "POST", body: { files: { "index.html": "<h1>v2</h1>" } } });
  await page.goto(`/apps/${app.id}?tab=config`);
  const key = page.getByLabel("Key", { exact: true });
  const value = page.getByLabel("Value", { exact: true });
  await key.fill("API_KEY");
  await value.fill("not-saved-yet");
  // Both the app list (store) and this app's details poll in the background.
  await nextRefresh(page, ["/v1/apps", `/v1/apps/${app.id}/status`]);
  await expect(key).toHaveValue("API_KEY");
  await expect(value).toHaveValue("not-saved-yet");

  await page.getByRole("tab", { name: /^Releases/ }).click();
  const rollBack = page.getByRole("button", { name: "Roll back to release #1" });
  await rollBack.focus();
  await nextRefresh(page, ["/v1/apps", `/v1/apps/${app.id}/status`]);
  await expect(rollBack).toBeFocused();
});

test("a confirmation never outlives its page: Back closes it, and nothing is deleted", async ({ page }) => {
  const alpha = await createStaticApp(page, "alpha-keep");
  const beta = await createStaticApp(page, "beta-keep");
  await page.goto(`/apps/${beta.id}`);
  await expect(page.getByRole("heading", { level: 1, name: beta.slug })).toBeVisible();
  // An in-app link to alpha (client-side navigation, so Back stays in the same page).
  await page.evaluate((href) => {
    const a = Object.assign(document.createElement("a"), { href, textContent: "to alpha" });
    document.querySelector("main")!.append(a);
    a.click();
  }, `/apps/${alpha.id}?tab=settings`);
  await expect(page.getByRole("heading", { level: 1, name: alpha.slug })).toBeVisible();

  const deletes: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "DELETE") deletes.push(r.url());
  });
  await page.getByRole("button", { name: "Delete app…" }).click();
  const confirm = page.getByRole("alertdialog", { name: `Delete ${alpha.slug}?` });
  await expect(confirm).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { level: 1, name: beta.slug })).toBeVisible();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(deletes).toEqual([]);
  // Both still exist (the list also has apps other tests opened to everyone at acme.com).
  const { apps } = await api<{ apps: { id: string }[] }>(page, "/v1/apps");
  expect(apps.map((a) => a.id)).toEqual(expect.arrayContaining([alpha.id, beta.id]));
});

test("a panel whose data fails to load says so, with a Retry", async ({ page }) => {
  const app = await createStaticApp(page, "flaky-db");
  // The real response's headers (CORS), with a failure in place of its body.
  await page.route("**/v1/apps/*/db", async (route) =>
    route.fulfill({
      response: await route.fetch(),
      status: 503,
      body: JSON.stringify({ error: "unavailable", message: "Database is unavailable" }),
    }),
  );
  await page.goto(`/apps/${app.id}?tab=data`);
  const panel = page.getByRole("tabpanel", { name: "Data" });
  const alert = panel.getByRole("alert");
  await expect(alert).toContainText("Couldn't load the database");
  await expect(alert).toContainText("Database is unavailable");
  await expect(panel.getByText("No database yet")).toHaveCount(0);
  await expectAccessible(page);

  await page.unroute("**/v1/apps/*/db");
  await alert.getByRole("button", { name: "Retry" }).click();
  await expect(panel.getByRole("heading", { name: "No database yet" })).toBeVisible();
  await expect(panel.getByRole("alert")).toHaveCount(0);
});

test("a deep link to an app's config (the Control Plane's secrets link) opens that tab", async ({ page }) => {
  const app = await createStaticApp(page, "secrets-link");
  await page.goto(`/?app=${app.id}`);
  await expect(page).toHaveURL(new RegExp(`/apps/${app.id}\\?tab=config$`));
  await expect(page.getByRole("tab", { name: "Config & secrets" })).toHaveAttribute("aria-selected", "true");
});

test("sharing: validation, invite, general access, and focus back on Share", async ({ page }) => {
  const app = await createStaticApp(page, "share-me");
  await page.goto(`/apps/${app.id}`);
  const shareButton = page.getByRole("button", { name: "Share" });
  await shareButton.click();

  const dialog = page.getByRole("dialog", { name: `Share “${app.slug}”` });
  await expect(dialog).toBeVisible();
  // Nobody else can open it yet: the dialog asks who should, first.
  await dialog.getByRole("button", { name: /^Specific people/ }).click();
  const email = dialog.getByLabel("Add people by email");
  await expect(email).toBeFocused();
  await email.fill("not-an-email");
  await dialog.getByRole("button", { name: "Invite" }).click();
  await expect(dialog.getByText("Enter an email address, like bob@acme.com.")).toBeVisible();
  await expect(email).toHaveAttribute("aria-invalid", "true");

  await email.fill("bob@acme.com");
  await dialog.getByRole("button", { name: "Invite" }).click();
  await expect(dialog.getByRole("button", { name: "Remove bob@acme.com" })).toBeVisible();
  await expect(email).toHaveValue("");
  // Done: who can open it now, and the link to send them.
  await expect(dialog.getByText("bob@acme.com can open it now")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Copy the link" })).toBeVisible();

  // General access is staged: arrowing through the radios (which selects as it goes) sends nothing.
  const shareCalls: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "PUT" && r.url().endsWith("/shares")) shareCalls.push(r.postData() ?? "");
  });
  const restricted = dialog.getByRole("radio", { name: /Restricted/ });
  const org = dialog.getByRole("radio", { name: /Anyone at acme\.com/ });
  const anyone = dialog.getByRole("radio", { name: /Anyone with the link/ });
  await restricted.focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(anyone).toBeChecked();
  const save = dialog.getByRole("button", { name: "Save general access" });
  await expect(save).toBeVisible();
  expect(shareCalls).toEqual([]);
  expect((await api<{ app: { visibility: string } }>(page, `/v1/apps/${app.id}/status`)).app.visibility).toBe("restricted");

  // Users pick the visible card; the radio input itself is visually hidden. Save applies it.
  await dialog.getByText("Anyone at acme.com", { exact: true }).click();
  await expect(org).toBeChecked();
  expect(shareCalls).toEqual([]);
  await save.click();
  await expect(page.getByRole("status").filter({ hasText: `Updated who can open ${app.slug}` })).toBeVisible();
  expect(shareCalls).toEqual([JSON.stringify({ visibility: "org" })]);
  await expect(save).toBeHidden();
  // The Save button is gone and data refreshed: keyboard focus stays in the dialog, on the choice.
  await expect(org).toBeChecked();
  await expect(org).toBeFocused();
  await expectAccessible(page);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(shareButton).toBeFocused();
  await expect(page.getByText("Anyone at acme.com").first()).toBeVisible();
});

test("without a .env.schema, a key listed from earlier config is changed as a secret (the server refuses it as config)", async ({ page }) => {
  const app = await createStaticApp(page, "no-schema", { "index.html": "<h1>hi</h1>" });
  // The live release has no schema; GREETING is listed only because config still holds it.
  await page.route(`**/v1/apps/${app.id}/status`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const env = [{ key: "GREETING", type: "string", sensitive: false, required: false, buildArg: false, is_set: true, value: "Hello" }];
    await route.fulfill({ response, json: { ...body, env_schema: { has_schema: false, entries: env, missing_required: [] } } });
  });
  await page.goto(`/apps/${app.id}?tab=config`);
  const panel = page.getByRole("tabpanel", { name: "Config & secrets" });
  await panel.getByRole("row", { name: /GREETING/ }).getByRole("button", { name: "Change GREETING" }).click();
  const value = panel.getByLabel("Value", { exact: true });
  await expect(value).toHaveValue("");
  await expect(value).toHaveAttribute("type", "password");
  await value.fill("Good morning");
  const saved = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith(`/v1/apps/${app.id}/secrets`));
  await panel.getByRole("button", { name: "Save secret" }).click();
  expect((await saved).postDataJSON()).toEqual({ secrets: { GREETING: "Good morning" } });
});

test("saving a secret marks it set, and its value is never shown back", async ({ page }) => {
  const secret = "s3cr3t-value-for-e2e";
  const app = await createStaticApp(page, "secret-keeper", {
    "index.html": "<h1>hi</h1>",
    ".env.schema": "# @sensitive @required\nAPI_KEY=\n",
  });
  await page.goto(`/apps/${app.id}?tab=config`);
  const panel = page.getByRole("tabpanel", { name: "Config & secrets" });
  const row = panel.getByRole("row", { name: /API_KEY/ });
  await expect(row).toContainText("Missing");

  // The row's button fills in the key and moves to the value.
  await row.getByRole("button", { name: "Set API_KEY" }).click();
  const key = panel.getByLabel("Key", { exact: true });
  const value = panel.getByLabel("Value", { exact: true });
  await expect(key).toHaveValue("API_KEY");
  await expect(value).toBeFocused();
  await value.fill(secret);
  const saved = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith(`/v1/apps/${app.id}/secrets`));
  await panel.getByRole("button", { name: "Save secret" }).click();
  expect((await saved).postDataJSON()).toEqual({ secrets: { API_KEY: secret } });

  await expect(page.getByRole("status").filter({ hasText: "Saved API_KEY" })).toBeVisible();
  await expect(row.getByRole("button", { name: "Change API_KEY" })).toBeVisible();
  await expect(row).not.toContainText("Missing");
  await expect(key).toHaveValue("");
  await expect(value).toHaveValue("");
  // Never shown back: not on the page, not in anything the dashboard loads.
  await expect(page.locator("body")).not.toContainText(secret);
  expect(JSON.stringify(await api(page, `/v1/apps/${app.id}/status`))).not.toContain(secret);
  await page.reload();
  await expect(panel.getByRole("button", { name: "Change API_KEY" })).toBeVisible();
  expect(await page.content()).not.toContain(secret);
});

test("Run now sends the job, shows it running, then says how it went", async ({ page }) => {
  const app = await createStaticApp(page, "cron-runner", {
    "index.html": "<h1>hi</h1>",
    "easier.toml": '[[crons]]\nname = "nightly"\nschedule = "0 3 * * *"\npath = "/jobs/nightly"\n',
  });
  const runPath = `/v1/apps/${app.id}/crons/nightly/run`;
  await page.goto(`/apps/${app.id}?tab=jobs`);
  const panel = page.getByRole("tabpanel", { name: "Jobs & webhooks" });
  await expect(panel.getByRole("listitem").filter({ hasText: "nightly" })).toContainText("0 3 * * *");

  // The dev control plane really sends it; no app server answers there, so the dashboard reports the failure.
  const sent = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === runPath);
  await panel.getByRole("button", { name: "Run now nightly" }).click();
  await sent;
  await expect(page.getByRole("status").filter({ hasText: "nightly failed" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Run now nightly" })).toBeEnabled();

  // A run that succeeds (the control plane's answer, held until the in-progress state is checked).
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  await page.route(`**${runPath}`, async (route) => {
    await answered;
    await route.fulfill({
      status: 200,
      headers: { "Access-Control-Allow-Origin": "http://localhost:3100", "Access-Control-Allow-Credentials": "true" },
      json: { ok: true, status: 200, duration_ms: 42, body: "done" },
    });
  });
  await panel.getByRole("button", { name: "Run now nightly" }).click();
  const running = panel.getByRole("button", { name: "Running… nightly" });
  await expect(running).toBeDisabled();
  answer();
  await expect(page.getByRole("status").filter({ hasText: "nightly ran" })).toContainText("HTTP 200 in 42 ms");
  await expect(panel.getByRole("button", { name: "Run now nightly" })).toBeEnabled();
});

test("rolling back, once confirmed, makes the older release live again", async ({ page }) => {
  const app = await createStaticApp(page, "roll-me");
  await api(page, `/v1/apps/${app.id}/deploy`, { method: "POST", body: { files: { "index.html": "<h1>v2</h1>" } } });
  await page.goto(`/apps/${app.id}?tab=releases`);
  const releases = page.getByRole("list", { name: "Releases, newest first" });
  const first = releases.getByRole("listitem").filter({ hasText: "#1" });
  const second = releases.getByRole("listitem").filter({ hasText: "#2" });
  await expect(second).toContainText("Live");

  await first.getByRole("button", { name: "Roll back to release #1" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Roll back to release #1?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Roll back to #1" }).click();
  await expect(confirm).toBeHidden();

  await expect(page.getByRole("status").filter({ hasText: "Release #1 is live again" })).toBeVisible();
  await expect(first).toContainText("Live");
  await expect(first.getByRole("button", { name: "Roll back to release #1" })).toHaveCount(0);
  await expect(second.getByRole("button", { name: "Roll back to release #2" })).toBeVisible();
  const { app: after, releases: list } = await api<{ app: { active_release_id: string }; releases: { id: string; seq_num: number }[] }>(
    page,
    `/v1/apps/${app.id}/status`,
  );
  expect(after.active_release_id).toBe(list.find((r) => r.seq_num === 1)!.id);
});

test("renaming an app validates the name, then moves the app to it", async ({ page }) => {
  const app = await createStaticApp(page, "old-name");
  const next = uniqueSlug("new-name");
  await page.goto(`/apps/${app.id}?tab=settings`);
  const name = page.getByLabel("App name");
  const rename = page.getByRole("button", { name: "Rename" });
  await expect(name).toHaveValue(app.slug);
  await expect(rename).toBeDisabled();

  await name.fill("ab");
  await rename.click();
  await expect(page.getByText("Use at least 3 letters, digits or dashes.")).toBeVisible();
  await expect(name).toHaveAttribute("aria-invalid", "true");

  await name.fill(next);
  await rename.click();
  await expect(page.getByRole("status").filter({ hasText: `Renamed ${app.slug} to ${next}` })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: next })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText(next);
  await expect(name).not.toHaveAttribute("aria-invalid", "true");
  await expect(rename).toBeDisabled();
  expect((await api<{ app: { slug: string } }>(page, `/v1/apps/${app.id}/status`)).app.slug).toBe(next);
});

test("Jobs shows each cron's schedule and its runs, missed and failed ones included", async ({ page }) => {
  const app = await createStaticApp(page, "cron-history", {
    "index.html": "<h1>hi</h1>",
    "easier.toml": '[[crons]]\nname = "digest"\nschedule = "0 9 * * 1-5"\ntimezone = "Europe/Warsaw"\npath = "/__cron/digest"\n',
  });
  const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const run = (status: string, minutesAgo: number, extra: Record<string, unknown> = {}) => ({
    trigger: "schedule",
    status,
    scheduled_at: iso(minutesAgo),
    started_at: iso(minutesAgo),
    finished_at: iso(minutesAgo),
    http_status: null,
    duration_ms: 0,
    detail: null,
    actor_email: null,
    ...extra,
  });
  const runs = [
    run("missed", 5, { detail: "The app didn't start in time; nothing ran. Try again." }),
    run("failed", 65, { http_status: 500, duration_ms: 300, detail: "The app answered HTTP 500." }),
    run("succeeded", 125, { http_status: 200, duration_ms: 120 }),
  ];
  // Crons running on schedule (EventBridge), as a control plane with scheduling enabled reports them.
  await page.route(`**/v1/apps/${app.id}/status`, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { crons: Array<Record<string, unknown>> };
    await route.fulfill({
      response,
      json: {
        ...body,
        cron_scheduling: "enabled",
        crons: body.crons.map((c) => ({
          ...c,
          scheduling: { state: "active", expression: "cron(0 9 ? * MON,TUE,WED,THU,FRI *)", timezone: "Europe/Warsaw", error: null },
          last_run: runs[0],
          recent_runs: runs,
        })),
      },
    });
  });
  await page.goto(`/apps/${app.id}?tab=jobs`);
  const panel = page.getByRole("tabpanel", { name: "Jobs & webhooks" });
  const row = panel.getByRole("listitem").filter({ hasText: "digest" }).first();
  await expect(row).toContainText("Scheduled");
  await expect(row).toContainText("0 9 * * 1-5 · Europe/Warsaw");
  await expect(row).toContainText("Last run");
  await expect(row).toContainText("Missed");
  await expect(row).toContainText("The app didn't start in time");
  await row.getByText("Recent runs (3)").click();
  await expect(row.getByText("HTTP 500 · 300 ms")).toBeVisible();
  await expect(row.getByText("HTTP 200 · 120 ms")).toBeVisible();
  await expectAccessible(page);
});

test("a refresh that adds or reorders settings and jobs keeps each row with its item", async ({ page }) => {
  const app = await createStaticApp(page, "keyed-rows");
  const setting = (key: string, set: boolean) => ({ key, type: "string", sensitive: true, required: true, is_set: set });
  const job = (name: string) => ({ name, schedule: "0 * * * *", path: `/jobs/${name}` });
  // What the next status responses list (the app itself declares none).
  let env = [setting("B_TOKEN", true)];
  let crons = [job("nightly")];
  await page.route(`**/v1/apps/${app.id}/status`, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ response, json: { ...body, env_schema: { has_schema: true, entries: env, missing_required: [] }, crons } });
  });

  await page.goto(`/apps/${app.id}?tab=config`);
  const change = page.getByRole("button", { name: "Change B_TOKEN" });
  await change.focus();
  // A setting appears above the focused one: focus stays on B_TOKEN's button, not on whatever row is first now.
  env = [setting("A_URL", false), setting("B_TOKEN", true)];
  await expect(page.getByRole("button", { name: "Set A_URL" })).toBeVisible();
  await expect(change).toBeFocused();
  const rows = page.getByRole("tabpanel", { name: "Config & secrets" }).getByRole("row");
  await expect(rows.nth(1)).toContainText("A_URL");
  await expect(rows.nth(1)).toContainText("Missing");
  // Reordered: each row shows its own setting.
  env = [setting("B_TOKEN", true), setting("A_URL", false)];
  await expect(rows.nth(1)).toContainText("B_TOKEN");
  await expect(rows.nth(1)).not.toContainText("Missing");
  await expect(rows.nth(2)).toContainText("A_URL");
  await expect(rows.nth(2)).toContainText("Missing");

  await page.getByRole("tab", { name: /^Jobs/ }).click();
  const runNightly = page.getByRole("button", { name: "Run now nightly" });
  await runNightly.focus();
  crons = [job("hourly"), job("nightly")];
  await expect(page.getByRole("button", { name: "Run now hourly" })).toBeVisible();
  await expect(runNightly).toBeFocused();
  await expect(page.getByRole("listitem").filter({ hasText: "hourly" })).toContainText("/jobs/hourly");
});

test("a setting .env.schema says isn't secret is changed as config, shown, never saved as a secret", async ({ page }) => {
  const app = await createStaticApp(page, "greeter", {
    "index.html": "<h1>hi</h1>",
    ".env.schema": "# @sensitive=false\nGREETING=Hello\n\n# @sensitive @required\nAPI_KEY=\n",
  });
  await page.goto(`/apps/${app.id}?tab=config`);
  const panel = page.getByRole("tabpanel", { name: "Config & secrets" });
  const row = panel.getByRole("row", { name: /GREETING/ });
  await expect(row).toContainText("Hello");

  // Its button starts from the current value, in plain text: it isn't a secret.
  await row.getByRole("button", { name: "Change GREETING" }).click();
  const value = panel.getByLabel("Value", { exact: true });
  await expect(value).toHaveValue("Hello");
  await expect(value).toHaveAttribute("type", "text");
  await expect(panel.getByRole("heading", { name: "Change a setting" })).toBeVisible();
  await expect(panel).toContainText("isn't a secret");
  await expectAccessible(page);

  await value.fill("Good morning");
  const saved = page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith(`/v1/apps/${app.id}/config`));
  await panel.getByRole("button", { name: "Save setting" }).click();
  expect((await saved).postDataJSON()).toEqual({ vars: { GREETING: "Good morning" } });
  await expect(page.getByRole("status").filter({ hasText: "Saved GREETING" })).toBeVisible();
  await expect(row).toContainText("Good morning");

  // A secret's key turns the form back: hidden value, saved as a secret.
  await panel.getByRole("row", { name: /API_KEY/ }).getByRole("button", { name: "Set API_KEY" }).click();
  await expect(value).toHaveValue("");
  await expect(value).toHaveAttribute("type", "password");
  await expect(panel.getByRole("button", { name: "Save secret" })).toBeVisible();
});
