import { AxeBuilder } from "@axe-core/playwright";
import { test as base, expect, type Page } from "@playwright/test";

/** The control plane started by playwright.config.ts. */
export const API_URL = "http://localhost:4100";

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];

export interface TestUser {
  readonly email: string;
}

export interface AppRef {
  readonly id: string;
  readonly slug: string;
}

/** Calls the control plane as the signed-in browser user (the session cookie is shared with the page). */
export async function api<T = unknown>(page: Page, path: string, init: { method?: string; body?: unknown; token?: string } = {}): Promise<T> {
  const res = await page.request.fetch(`${API_URL}${path}`, {
    method: init.method ?? "GET",
    headers: {
      "Content-Type": "application/json",
      // Mutations must look like they come from the dashboard.
      Origin: "http://localhost:3100",
      ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
    },
    data: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  expect(res.ok(), `${init.method ?? "GET"} ${path} → ${res.status()} ${await res.text()}`).toBe(true);
  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as T;
}

/** Dev sign-in (EASIER_DEV_AUTH): sets the session cookie for the browser context. */
export async function signIn(page: Page, email: string): Promise<void> {
  await api(page, "/v1/auth/login", { method: "POST", body: { email } });
}

/** Creates and deploys a one-page static app through the API (faster than the UI where the UI isn't under test). */
export async function createStaticApp(page: Page, slug: string): Promise<AppRef> {
  const { app } = await api<{ app: AppRef }>(page, "/v1/apps", { method: "POST", body: { name: slug } });
  await api(page, `/v1/apps/${app.id}/deploy`, {
    method: "POST",
    body: { files: { "index.html": `<!doctype html><title>${slug}</title><h1>${slug}</h1>` } },
  });
  return app;
}

/**
 * Waits for the dashboard's next background refresh (polling, not something the test did) to land: every listed GET
 * has finished, and the page has rendered after it. Pass API paths, e.g. `/v1/apps` or `/v1/apps/<id>/status`.
 */
export async function nextRefresh(page: Page, paths: readonly string[]): Promise<void> {
  await Promise.all(
    paths.map(async (path) => {
      const res = await page.waitForResponse(
        (r) => r.request().method() === "GET" && new URL(r.url()).pathname === path,
        { timeout: 15_000 },
      );
      await res.finished();
    }),
  );
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

/** Asserts the page has no WCAG 2.2 A/AA (and axe best-practice) violations. */
export async function expectAccessible(page: Page, options: { disableRules?: readonly string[] } = {}): Promise<void> {
  // Motion is reduced (playwright.config.ts), but popups still unmount on `animationend`: let that happen.
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
  const result = await new AxeBuilder({ page })
    .withTags(WCAG_TAGS)
    .disableRules([...(options.disableRules ?? [])])
    .analyze();
  const violations = result.violations.map(
    (v) => `${v.impact} ${v.id}: ${v.help}\n    ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join("\n    ")}`,
  );
  expect(violations, violations.join("\n")).toEqual([]);
}

/**
 * Every test runs as its own freshly signed-in user (an auto fixture, so even tests that don't name `user` sign in),
 * so tests don't share apps and can run in parallel.
 */
export const test = base.extend<{ user: TestUser }>({
  user: [
    async ({ page }, use, testInfo) => {
      const tag = `${testInfo.project.name}-${testInfo.testId}-${testInfo.retry}`.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      const email = `e2e-${tag}@acme.com`;
      // Sign in before any page loads: a signed-out page's own session check could race with the new cookie.
      await signIn(page, email);
      await use({ email });
    },
    { auto: true },
  ],
});

export { expect };
