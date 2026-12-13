import type { Page } from "@playwright/test";
import { type AppRef, createStaticApp, expect, expectAccessible, test } from "./fixtures.ts";

/**
 * The dev control plane runs no containers, so the app is shown as a database app: its list entry and status are
 * patched, and the always-on answer is the test's (the real response's CORS headers, the test's status and body).
 */
async function asDatabaseApp(page: Page, app: AppRef, role = "owner") {
  const state = {
    alwaysOn: 0,
    refusal: null as null | { status: number; body: Record<string, unknown> },
    /** Holds the next GET /v1/apps answer (as the server gave it when asked) until this settles. */
    hold: null as null | { readonly until: Promise<void>; readonly onHeld: () => void },
  };
  const requests: unknown[] = [];
  const patch = (a: Record<string, unknown>) =>
    a["id"] === app.id
      ? { ...a, role, runtime_tier: "container", db_engine: "sqlite", container_state: "running", always_on: state.alwaysOn }
      : a;
  await page.route("**/v1/apps", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as { apps: Record<string, unknown>[] };
    const json = { ...body, apps: body.apps.map(patch) };
    const hold = state.hold;
    if (hold) {
      state.hold = null;
      hold.onHeld();
      await hold.until;
      await route.fulfill({ response, json, headers: { ...response.headers(), "x-test-held": "1" } });
      return;
    }
    await route.fulfill({ response, json });
  });
  await page.route(`**/v1/apps/${app.id}/status`, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { app: Record<string, unknown> };
    await route.fulfill({ response, json: { ...body, app: patch(body.app), runtime: { kind: "container", state: "running" } } });
  });
  await page.route(`**/v1/apps/${app.id}/always-on`, async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    const asked = route.request().postDataJSON() as { always_on: boolean };
    requests.push(asked);
    const response = await route.fetch();
    if (state.refusal) {
      await route.fulfill({ response, status: state.refusal.status, json: state.refusal.body });
      return;
    }
    state.alwaysOn = asked.always_on ? 1 : 0;
    await route.fulfill({ response, status: 200, json: { app: { id: app.id, always_on: state.alwaysOn } } });
  });
  return { state, requests };
}

test("the owner keeps a database app awake with a switch; a refusal over the plan's limit shows in a toast", async ({ page }) => {
  const app = await createStaticApp(page, "awake-app");
  const { state, requests } = await asDatabaseApp(page, app);
  await page.goto(`/apps/${app.id}?tab=settings`);
  const toggle = page.getByRole("switch", { name: "Keep this app awake" });
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toHaveAccessibleDescription(/It never sleeps, and counts toward your plan's database apps awake at once\./);
  await expectAccessible(page);
  // People click the visible label or track (the input itself is visually hidden).
  const label = page.getByText("Keep this app awake", { exact: true });

  // Over the plan's limit: the switch stays off and the toast says why.
  const quota =
    "You already have 3 of 3 database apps awake on the Free plan; let one sleep or pause it first. To raise the limit, ask the Easier team.";
  state.refusal = { status: 402, body: { error: "quota_exceeded", message: quota, limit: "awake_containers", used: 3, max: 3 } };
  await label.click();
  await expect(page.locator(".ui-toast").filter({ hasText: `Could not keep ${app.slug} awake` })).toContainText(quota);
  await expect(toggle).not.toBeChecked();

  // A refusal without a message of its own gets plain words.
  state.refusal = { status: 403, body: { error: "only_owner_can_set_always_on" } };
  await page.locator(".ui-switch-control").click();
  await expect(page.locator(".ui-toast").filter({ hasText: `Could not keep ${app.slug} awake` }).last()).toContainText(
    "Only the app's owner can keep it awake.",
  );
  await expect(toggle).not.toBeChecked();

  // On, with the keyboard; the overview says so.
  state.refusal = null;
  await toggle.focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("status").filter({ hasText: `${app.slug} stays awake` })).toBeVisible();
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeFocused();
  await expectAccessible(page);
  await page.getByRole("tab", { name: "Overview" }).click();
  await expect(page.getByText("Running · kept awake")).toBeVisible();

  // Off again.
  await page.getByRole("tab", { name: "Settings" }).click();
  await label.click();
  await expect(page.getByRole("status").filter({ hasText: `${app.slug} sleeps when idle again` })).toBeVisible();
  await expect(toggle).not.toBeChecked();
  expect(requests).toEqual([{ always_on: true }, { always_on: true }, { always_on: true }, { always_on: false }]);
});

test("an apps refresh that started before the switch was flipped can't flip it back", async ({ page }) => {
  const app = await createStaticApp(page, "stale-refresh");
  const { state } = await asDatabaseApp(page, app);
  await page.goto(`/apps/${app.id}?tab=settings`);
  const toggle = page.getByRole("switch", { name: "Keep this app awake" });
  await expect(toggle).not.toBeChecked();

  // A background refresh (the dashboard refreshes when the window gets focus) asks while the app may still sleep;
  // its answer (always_on 0) is held.
  let release!: () => void;
  const until = new Promise<void>((resolve) => (release = resolve));
  const held = new Promise<void>((onHeld) => (state.hold = { until, onHeld }));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await held;

  await page.getByText("Keep this app awake", { exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: `${app.slug} stays awake` })).toBeVisible();
  await expect(toggle).toBeChecked();
  expect(state.alwaysOn).toBe(1);

  // Every change of the switch from now on.
  await page.evaluate(() => {
    const root = document.querySelector(".ui-switch")!;
    const seen: boolean[] = [];
    (window as unknown as { switchStates: boolean[] }).switchStates = seen;
    new MutationObserver(() => seen.push(root.hasAttribute("data-checked"))).observe(root, { attributes: true });
  });
  const landed = page.waitForResponse((r) => r.headers()["x-test-held"] === "1");
  release();
  await (await landed).finished();
  // Long enough for the dashboard to have applied it (well short of the next 5 s poll).
  await page.waitForTimeout(500);
  await expect(toggle).toBeChecked();
  expect(await page.evaluate(() => (window as unknown as { switchStates: boolean[] }).switchStates)).not.toContain(false);
});

test("only the owner of a database app has the always-on switch", async ({ page }) => {
  // A static app never sleeps.
  const app = await createStaticApp(page, "static-awake");
  await page.goto(`/apps/${app.id}?tab=settings`);
  await expect(page.getByRole("button", { name: "Rename" })).toBeVisible();
  await expect(page.getByRole("switch")).toHaveCount(0);

  // An editor of a database app.
  const shared = await createStaticApp(page, "editor-awake");
  await asDatabaseApp(page, shared, "editor");
  await page.goto(`/apps/${shared.id}?tab=settings`);
  await expect(page.getByRole("button", { name: "Rename" })).toBeVisible();
  await expect(page.getByRole("switch")).toHaveCount(0);
  await expect(page.getByText("Only the owner can keep it awake.")).toBeVisible();
});
