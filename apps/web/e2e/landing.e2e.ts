import { expect, expectAccessible, test } from "./fixtures.ts";

test.beforeEach(async ({ page }) => {
  // The landing page is what signed-out visitors see.
  await page.context().clearCookies();
});

test("the landing page and its sign-in dialog are accessible", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expectAccessible(page);

  await page.getByRole("banner").getByRole("button", { name: "Start free" }).click();
  const dialog = page.getByRole("dialog", { name: "Sign in to Easier" });
  await expect(dialog).toBeVisible();
  await expectAccessible(page);
});

test("the sign-in dialog offers Google first when the API does", async ({ page }) => {
  await page.route("**/v1/auth/providers", (route) => route.fulfill({ json: { google: true, email: true } }));
  await page.goto("/");
  await page.getByRole("banner").getByRole("button", { name: "Start free" }).click();
  const dialog = page.getByRole("dialog", { name: "Sign in to Easier" });
  const google = dialog.getByRole("button", { name: "Continue with Google" });
  await expect(google).toBeVisible();
  // A top-level form post to the API, which sends the browser on to Google.
  await expect(google.locator("xpath=ancestor::form")).toHaveAttribute("action", /\/auth\/google\/start$/);
  await expect(google.locator("xpath=ancestor::form")).toHaveAttribute("method", "post");
  await expect(dialog.getByRole("textbox", { name: "Email" })).toBeVisible();
  await expectAccessible(page);
});

test("the Company card's design-partner dialog validates, sends and is accessible", async ({ page }) => {
  let posted: unknown = null;
  let release: () => void = () => {};
  const answered = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/v1/contact/design-partner", async (route) => {
    posted = route.request().postDataJSON();
    await answered;
    await route.fulfill({ json: { ok: true } });
  });
  await page.goto("/");
  const pricing = page.locator("#pricing");
  await expect(pricing.getByText("or $120 / year")).toBeVisible();
  // Built but off in production: listed as coming, under no plan.
  await expect(pricing.getByText("Coming soon: scheduled cron jobs, deploys from GitHub with PR previews.")).toBeVisible();
  await expect(pricing.getByText(/Coming to Pro/)).toHaveCount(0);
  await expect(pricing.getByText(/public links after a quick review/)).toBeVisible();
  await expect(pricing.getByRole("link", { name: "Read the setup guide" })).toHaveAttribute("href", /infra\/byoc\/cloudformation$/);
  const open = pricing.getByRole("button", { name: "Become a design partner" });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "Become a design partner" });
  await expect(dialog).toBeVisible();
  const name = dialog.getByRole("textbox", { name: "Name" });
  // Focus starts on the first field, and every field says it's required (and shows it).
  await expect(name).toBeFocused();
  for (const control of [
    name,
    dialog.getByRole("textbox", { name: "Work email" }),
    dialog.getByRole("textbox", { name: "Company" }),
    dialog.getByRole("combobox", { name: "Team size" }),
    dialog.getByRole("textbox", { name: "What would your teams build?" }),
  ]) {
    await expect(control).toHaveAttribute("required", "");
    await expect(control).toHaveAttribute("aria-required", "true");
  }
  await expect(dialog.getByText(/^\*?\s*Required$/)).toBeVisible();
  // Portaled outside .lp, the dialog still gets the landing page's tokens and type, but not its background.
  const looks = await dialog.evaluate((el) => {
    const positioner = el.closest(".lp-dialog-positioner")!;
    const input = el.querySelector("input")!;
    return {
      pink: getComputedStyle(positioner).getPropertyValue("--lp-pink").trim(),
      positionerBackground: getComputedStyle(positioner).backgroundColor,
      font: getComputedStyle(el).fontFamily,
      border: getComputedStyle(el).borderTopColor,
      inputFontSize: parseFloat(getComputedStyle(input).fontSize),
    };
  });
  expect(looks.pink).toBe("#ff4f9b");
  expect(looks.positionerBackground).toBe("rgba(0, 0, 0, 0)");
  expect(looks.font).toContain("Inter");
  expect(looks.border).toBe("rgba(255, 255, 255, 0.16)");
  // 16px or more: iOS Safari doesn't zoom in on focus.
  expect(looks.inputFontSize).toBeGreaterThanOrEqual(16);
  await expectAccessible(page);

  // Nothing filled in: the first missing field is named and focused.
  await dialog.getByRole("button", { name: "Send" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Enter your name.");
  await expect(name).toBeFocused();
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expectAccessible(page);

  await name.fill("Ada Lovelace");
  await dialog.getByRole("textbox", { name: "Work email" }).fill("ada@example");
  await dialog.getByRole("textbox", { name: "Company" }).fill("Analytical Engines");
  await dialog.getByRole("textbox", { name: "What would your teams build?" }).fill("Dashboards for finance.");
  // The team size really starts on the placeholder, not on the first size.
  const teamSize = dialog.getByRole("combobox", { name: "Team size" });
  await expect(teamSize).toHaveValue("");
  await dialog.getByRole("textbox", { name: "Work email" }).fill("ada@example.test");
  await dialog.getByRole("button", { name: "Send" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Choose your team size.");
  await expect(teamSize).toBeFocused();
  expect(posted).toBeNull();

  await teamSize.selectOption("11-50");
  await dialog.getByRole("textbox", { name: "Work email" }).fill("ada@example");
  await dialog.getByRole("button", { name: "Send" }).click();
  await expect(dialog.getByRole("alert")).toContainText("valid work email");
  await expect(dialog.getByRole("textbox", { name: "Work email" })).toBeFocused();

  await dialog.getByRole("textbox", { name: "Work email" }).fill("ada@example.test");
  await dialog.getByRole("button", { name: "Send" }).click();
  // While sending, the button can't be pressed again.
  await expect(dialog.getByRole("button", { name: "Sending…" })).toBeDisabled();
  release();
  await expect(dialog.getByText("Thanks — we'll reply by email.")).toBeVisible();
  expect(posted).toEqual({
    name: "Ada Lovelace",
    email: "ada@example.test",
    company: "Analytical Engines",
    team_size: "11-50",
    message: "Dashboards for finance.",
    hp_contact_url: "",
  });
  await expectAccessible(page);

  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
});

test("the design-partner form says when it's off, and points to the setup guide", async ({ page }) => {
  // The e2e control plane has no EASIER_CONTACT_EMAIL: the real endpoint answers 503 (cross-origin, like sign-in).
  await page.goto("/");
  await page.locator("#pricing").getByRole("button", { name: "Become a design partner" }).click();
  const dialog = page.getByRole("dialog", { name: "Become a design partner" });
  await dialog.getByRole("textbox", { name: "Name" }).fill("Ada Lovelace");
  await dialog.getByRole("textbox", { name: "Work email" }).fill("ada@example.test");
  await dialog.getByRole("textbox", { name: "Company" }).fill("Analytical Engines");
  await dialog.getByRole("combobox", { name: "Team size" }).selectOption("1-10");
  await dialog.getByRole("textbox", { name: "What would your teams build?" }).fill("Dashboards.");
  await dialog.getByRole("button", { name: "Send" }).click();
  await expect(dialog.getByText("The design-partner form isn't available right now.")).toBeVisible();
  await expect(dialog.getByRole("link", { name: "setup guide" })).toHaveAttribute("href", /infra\/byoc\/cloudformation$/);
  await expectAccessible(page);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  // Reopened, it's the form again (kept as filled in), so the visitor can try once it's on.
  await page.locator("#pricing").getByRole("button", { name: "Become a design partner" }).click();
  await expect(dialog.getByRole("textbox", { name: "Company" })).toHaveValue("Analytical Engines");
  await expect(dialog.getByRole("button", { name: "Send" })).toBeEnabled();
});

test("the design-partner dialog can be closed while sending, without sending twice", async ({ page }) => {
  let calls = 0;
  let release: () => void = () => {};
  const answered = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/v1/contact/design-partner", async (route) => {
    calls++;
    await answered;
    await route.fulfill({ json: { ok: true } });
  });
  await page.goto("/");
  const open = page.locator("#pricing").getByRole("button", { name: "Become a design partner" });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "Become a design partner" });
  await dialog.getByRole("textbox", { name: "Name" }).fill("Ada Lovelace");
  await dialog.getByRole("textbox", { name: "Work email" }).fill("ada@example.test");
  await dialog.getByRole("textbox", { name: "Company" }).fill("Analytical Engines");
  await dialog.getByRole("combobox", { name: "Team size" }).selectOption("1-10");
  await dialog.getByRole("textbox", { name: "What would your teams build?" }).fill("Dashboards.");
  await dialog.getByRole("button", { name: "Send" }).click();
  await expect(dialog.getByRole("button", { name: "Sending…" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  // Reopened mid-send: still sending, so it can't be sent again; the answer shows up when it comes.
  await open.click();
  await expect(dialog.getByRole("button", { name: "Sending…" })).toBeDisabled();
  release();
  await expect(dialog.getByText("Thanks — we'll reply by email.")).toBeVisible();
  expect(calls).toBe(1);
});

test("the design-partner form treats a 503 that isn't the form being off as retryable", async ({ page }) => {
  let calls = 0;
  await page.route("**/v1/contact/design-partner", (route) =>
    ++calls === 1 ? route.fulfill({ status: 503, body: "Service Unavailable" }) : route.fulfill({ json: { ok: true } }),
  );
  await page.goto("/");
  await page.locator("#pricing").getByRole("button", { name: "Become a design partner" }).click();
  const dialog = page.getByRole("dialog", { name: "Become a design partner" });
  await dialog.getByRole("textbox", { name: "Name" }).fill("Ada Lovelace");
  await dialog.getByRole("textbox", { name: "Work email" }).fill("ada@example.test");
  await dialog.getByRole("textbox", { name: "Company" }).fill("Analytical Engines");
  await dialog.getByRole("combobox", { name: "Team size" }).selectOption("1-10");
  await dialog.getByRole("textbox", { name: "What would your teams build?" }).fill("Dashboards.");
  await dialog.getByRole("button", { name: "Send" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Try again");
  await dialog.getByRole("button", { name: "Send" }).click();
  await expect(dialog.getByText("Thanks — we'll reply by email.")).toBeVisible();
});

test("the design-partner form shows the API's errors in plain words and lets the visitor retry", async ({ page }) => {
  let calls = 0;
  await page.route("**/v1/contact/design-partner", (route) =>
    ++calls === 1
      ? route.fulfill({ status: 502, json: { error: "send_failed", message: "We couldn't send your message." } })
      : route.fulfill({ json: { ok: true } }),
  );
  await page.goto("/");
  await page.locator("#pricing").getByRole("button", { name: "Become a design partner" }).click();
  const dialog = page.getByRole("dialog", { name: "Become a design partner" });
  await dialog.getByRole("textbox", { name: "Name" }).fill("Ada Lovelace");
  await dialog.getByRole("textbox", { name: "Work email" }).fill("ada@example.test");
  await dialog.getByRole("textbox", { name: "Company" }).fill("Analytical Engines");
  await dialog.getByRole("combobox", { name: "Team size" }).selectOption("51-200");
  await dialog.getByRole("textbox", { name: "What would your teams build?" }).fill("Dashboards.");
  await dialog.getByRole("button", { name: "Send" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("We couldn't send your message. Try again in a minute.");
  await dialog.getByRole("button", { name: "Send" }).click();
  await expect(dialog.getByText("Thanks — we'll reply by email.")).toBeVisible();
});
