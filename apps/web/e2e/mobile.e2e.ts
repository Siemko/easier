import type { Page } from "@playwright/test";
import { createStaticApp, expect, expectAccessible, test } from "./fixtures.ts";

/**
 * WCAG 1.4.10 (Reflow): the page doesn't scroll sideways, and no text or control sticks out past the viewport (the
 * landing page clips horizontal overflow, so the scroll width alone wouldn't show it). Only content that needs two
 * dimensions (data tables, code, log lines) and the tab strip may scroll sideways, inside their own scrollers.
 */
async function expectReflow(page: Page, where: string): Promise<void> {
  // Popups unmount on `animationend`; measure once they've settled.
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
  const problems = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const found: string[] = [];
    if (document.documentElement.scrollWidth > width) {
      found.push(`the page scrolls sideways (${document.documentElement.scrollWidth}px in ${width}px)`);
    }
    const scrolls = (el: Element) => {
      const x = getComputedStyle(el).overflowX;
      return x === "auto" || x === "scroll";
    };
    const sideScrollers = ".ui-table-scroll, .ui-tabs-scroll, .logs-view, pre, .lp-term, .lp-harness-list";
    for (const el of document.querySelectorAll("body *")) {
      if (scrolls(el) && el.scrollWidth > el.clientWidth + 1 && !el.matches(sideScrollers)) {
        found.push(`${el.tagName.toLowerCase()}.${[...el.classList].join(".")} scrolls sideways (${el.scrollWidth}px in ${el.clientWidth}px)`);
      }
    }
    const exempt = (el: Element): boolean => {
      for (let a: Element | null = el; a && a !== document.body; a = a.parentElement) {
        if (a.getAttribute("aria-hidden") === "true") return true;
        if (a !== el && scrolls(a)) return true;
        const style = getComputedStyle(a);
        if (style.visibility === "hidden" || style.display === "none") return true;
        // Visually hidden (screen-reader only) text.
        if (style.clip === "rect(0px, 0px, 0px, 0px)" || style.clipPath === "inset(50%)") return true;
      }
      return false;
    };
    const interactive = "a[href], button, input, select, textarea, [role=button], [role=tab], [tabindex='0']";
    for (const el of document.querySelectorAll("body *")) {
      const hasText = [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim() !== "");
      if (!hasText && !el.matches(interactive)) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.right <= width + 1 && r.left >= -1) continue;
      if (exempt(el)) continue;
      const label = `${el.tagName.toLowerCase()}${el.className ? `.${String(el.className).trim().split(/\s+/).join(".")}` : ""}`;
      found.push(`${label} “${(el.textContent ?? "").trim().slice(0, 40)}” spans ${Math.round(r.left)}–${Math.round(r.right)}px`);
    }
    return found.slice(0, 8);
  });
  expect(problems, `reflow on ${where}:\n${problems.join("\n")}`).toEqual([]);
}

test("phone: no horizontal scroll, drawer navigation, accessible", async ({ page }) => {
  const app = await createStaticApp(page, "pocket-app");
  await page.goto("/apps");
  await expect(page.getByRole("heading", { level: 1, name: "My apps" })).toBeVisible();
  await expectAccessible(page);

  const openNav = page.getByRole("button", { name: "Open navigation" });
  await openNav.click();
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await expect(drawer).toBeVisible();
  await expectAccessible(page);
  await expectReflow(page, "the navigation drawer");
  await drawer.getByRole("link", { name: /Settings/ }).click();
  await expect(drawer).toBeHidden();
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();

  await page.goto(`/apps/${app.id}`);
  await expect(page.getByRole("heading", { level: 1, name: app.slug })).toBeVisible();
  await expect(page.getByText("Live release")).toBeVisible();
  const tabs = ["releases", "logs", "config", "data", "jobs", "settings"].map((t) => `/apps/${app.id}?tab=${t}`);
  for (const path of ["/apps", `/apps/${app.id}`, ...tabs, "/shared", "/templates", "/approvals", "/connectors", "/environments", "/settings"]) {
    await page.goto(path);
    await expect(page.locator("[data-page-title]")).toBeVisible();
    await expect(page.getByRole("status", { name: /^Loading/ })).toHaveCount(0);
    await expectReflow(page, path);
  }
});

test("phone: dialogs fit the screen", async ({ page }) => {
  const app = await createStaticApp(page, "pocket-dialogs");

  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const newApp = page.getByRole("dialog", { name: "New app" });
  await expect(newApp).toBeVisible();
  for (const tab of await newApp.getByRole("tab").all()) {
    await tab.click();
    await expectReflow(page, `the New app dialog (${await tab.textContent()})`);
  }
  await page.keyboard.press("Escape");
  await expect(newApp).toBeHidden();

  await page.goto(`/apps/${app.id}`);
  await page.getByRole("button", { name: "Share" }).click();
  await expect(page.getByRole("dialog", { name: `Share “${app.slug}”` })).toBeVisible();
  await expectReflow(page, "the share dialog");
  await page.keyboard.press("Escape");

  await page.goto(`/apps/${app.id}?tab=settings`);
  await page.getByRole("button", { name: "Delete app…" }).click();
  await expect(page.getByRole("alertdialog", { name: `Delete ${app.slug}?` })).toBeVisible();
  await expectReflow(page, "the delete confirmation");
  await page.keyboard.press("Escape");

  await page.goto("/settings");
  await page.getByRole("button", { name: "Create agent token" }).click();
  await expect(page.getByRole("dialog", { name: "Your agent token" })).toBeVisible();
  await expectReflow(page, "the agent token dialog");
  await page.getByRole("button", { name: "I've copied it" }).click();

  await page.goto("/connectors");
  await page.getByRole("button", { name: "New connector" }).first().click();
  await expect(page.getByRole("dialog", { name: "New connector" })).toBeVisible();
  await expectReflow(page, "the new connector dialog");
  await page.keyboard.press("Escape");

  await page.goto("/environments");
  await page.getByRole("button", { name: "Connect AWS account" }).click();
  await expect(page.getByRole("dialog", { name: "Connect an AWS account" })).toBeVisible();
  await expectReflow(page, "the connect AWS dialog");
});

test("phone: the landing page and its dialogs reflow", async ({ page }) => {
  await page.context().clearCookies();
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expectReflow(page, "the landing page");
  await page.getByRole("banner").getByRole("button", { name: "Start free" }).click();
  await expect(page.getByRole("dialog", { name: "Sign in to Easier" })).toBeVisible();
  await expectReflow(page, "the sign-in dialog");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Sign in to Easier" })).toBeHidden();

  await page.locator("#pricing").getByRole("button", { name: "Become a design partner" }).click();
  const partner = page.getByRole("dialog", { name: "Become a design partner" });
  await expect(partner).toBeVisible();
  await expectReflow(page, "the design-partner dialog");
  await partner.getByRole("button", { name: "Send" }).click();
  await expect(partner.getByRole("alert")).toBeVisible();
  await expectReflow(page, "the design-partner dialog with an error");
  await expectAccessible(page);
});

test("phone: the New app dialog's GitHub tab fits the screen with repositories listed", async ({ page }) => {
  const connected = {
    enabled: true,
    install_url: "https://github.com/apps/easier/installations/new",
    connect_url: "http://localhost:4100/github/connect",
    connection: { login: "octo", connected_at: "2026-12-01T00:00:00.000Z" },
    repositories: [
      { id: 11, full_name: "a-rather-long-organization-name/an-even-longer-repository-name-for-the-site", private: true, default_branch: "main" },
      { id: 12, full_name: "acme/docs", private: false, default_branch: "trunk" },
    ],
  };
  await page.route("**/v1/github", (route) => route.fulfill({ json: connected }));
  await page.goto("/apps");
  await page.getByRole("button", { name: "New app" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New app" });
  await dialog.getByRole("tab", { name: "GitHub" }).click();
  await dialog.locator("label.newapp-repo").first().click();
  await expect(dialog.getByLabel("Branch")).toBeVisible();
  await expectReflow(page, "the New app dialog (GitHub, connected)");
  await expectAccessible(page);

  await page.route("**/v1/github", (route) => route.fulfill({ json: { ...connected, connection: null, repositories: [] } }), { times: 1 });
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "New app" }).first().click();
  await page.getByRole("dialog", { name: "New app" }).getByRole("tab", { name: "GitHub" }).click();
  await expect(page.getByRole("dialog", { name: "New app" }).getByRole("button", { name: "Connect GitHub" })).toBeVisible();
  await expectReflow(page, "the New app dialog (GitHub, not connected)");
});
