import { createStaticApp, expect, expectAccessible, signIn, test } from "./fixtures.ts";

/** In EASIER_OPERATOR_EMAILS of the control plane playwright.config.ts starts. */
const OPERATOR = "e2e-operator@acme.com";
const API_URL = "http://localhost:4100";

test("people who aren't operators don't see Trust & safety, and the page says it's for operators", async ({ page }) => {
  await page.goto("/apps");
  await expect(page.getByRole("heading", { level: 1, name: "My apps" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Trust & safety" })).toHaveCount(0);

  await page.goto("/ops/abuse");
  await expect(page.getByRole("heading", { level: 1, name: "Trust & safety" })).toBeVisible();
  await expect(page.getByText("Operators only")).toBeVisible();
  await expectAccessible(page);
});

test("review request + abuse report flow into /ops/abuse where an operator approves, quarantines and resolves", async ({
  page,
}) => {
  const userEmail = `abuse-e2e-${Date.now()}@gmail.com`;
  await signIn(page, userEmail);
  const app = await createStaticApp(page, "abuse-e2e");

  // User opens Share dialog, selects "Anyone with the link" -> sees review prompt -> requests review.
  await page.goto(`/apps/${app.id}`);
  await page.getByRole("button", { name: "Share" }).click();
  await page.getByRole("dialog").getByText("Anyone with the link", { exact: true }).click();
  await expect(page.getByText("Quick review needed for public sharing")).toBeVisible();
  await page.getByRole("button", { name: "Request review" }).click();
  await expect(page.getByText("Public sharing review pending")).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();

  // File an abuse report against the app via the public API.
  const reportRes = await page.request.post(`${API_URL}/v1/abuse/reports`, {
    data: { app: app.id, reason: "phishing", details: "E2E reported app" },
  });
  expect(reportRes.status()).toBe(201);

  // Operator opens /ops/abuse, sees both the report and the review request, approves, quarantines, and resolves.
  await signIn(page, OPERATOR);
  await page.goto("/apps");
  const nav = page.getByRole("navigation", { name: "Main" });
  await nav.getByRole("link", { name: "Trust & safety" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Trust & safety" })).toBeVisible();

  const reviewsTable = page.getByRole("table", { name: "Public-sharing review requests" });
  await expect(reviewsTable).toContainText(userEmail);
  const reportsTable = page.getByRole("table", { name: "Abuse reports" });
  await expect(reportsTable).toContainText(app.slug);
  await expectAccessible(page);

  await reviewsTable.locator("tr", { hasText: userEmail }).getByRole("button", { name: "Approve" }).click();
  await expect(reviewsTable.locator("tr", { hasText: userEmail })).toHaveCount(0);

  const reportRow = reportsTable.locator("tr", { hasText: app.slug }).first();
  await reportRow.getByRole("button", { name: "Quarantine app" }).click();
  await expect(reportRow).toContainText("operator hold");
  await reportRow.getByRole("button", { name: "Resolve" }).click();
  await expect(reportsTable.locator("tr", { hasText: app.slug })).toHaveCount(0);
});
