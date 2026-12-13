import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests of the signed-in dashboard (`bun run test:e2e`): a fresh dev control plane (dev sign-in, SQLite in a
 * temp dir) and the Vite dev server, on their own ports so they don't clash with a running `bun run dev`.
 * Files are `*.e2e.ts` so `bun test` (unit tests) doesn't pick them up.
 */
const API_PORT = 4100;
const WEB_PORT = 3100;
const API_URL = `http://localhost:${API_PORT}`;
const WEB_URL = `http://localhost:${WEB_PORT}`;

// Each run starts from an empty control plane (reused only when a server is already up locally).
const dataDir = process.env["EASIER_E2E_DATA_DIR"] ?? mkdtempSync(join(tmpdir(), "easier-e2e-"));
process.env["EASIER_E2E_DATA_DIR"] = dataDir;

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.e2e.ts",
  fullyParallel: true,
  forbidOnly: !!process.env["CI"],
  retries: process.env["CI"] ? 1 : 0,
  workers: process.env["CI"] ? 2 : undefined,
  reporter: process.env["CI"] ? [["list"], ["html", { open: "never" }]] : "list",
  timeout: 45_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: WEB_URL,
    colorScheme: "dark",
    // Animations off (the dashboard honours prefers-reduced-motion): axe never sees a half-faded dialog.
    reducedMotion: "reduce",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1360, height: 900 } },
      testIgnore: "**/mobile.e2e.ts",
    },
    { name: "mobile", use: { ...devices["Pixel 7"] }, testMatch: "**/mobile.e2e.ts" },
    // WCAG 1.4.10 (Reflow): content works at 320 CSS px wide without scrolling sideways.
    {
      name: "phone-320",
      use: { ...devices["Pixel 7"], viewport: { width: 320, height: 640 } },
      testMatch: "**/mobile.e2e.ts",
    },
  ],
  webServer: [
    {
      command: "bun src/index.ts",
      cwd: "../control-plane",
      url: `${API_URL}/v1/me`,
      reuseExistingServer: !process.env["CI"],
      timeout: 60_000,
      env: {
        CONTROL_PLANE_PORT: String(API_PORT),
        IAP_PORT: "8180",
        WEB_ORIGIN: WEB_URL,
        EASIER_DEV_DIR: dataDir,
        EASIER_DEV_AUTH: "true",
        EASIER_DEV_MODE: "true",
        EASIER_ALLOW_INPROCESS_BUILD: "true",
        // The operator of e2e/ops-funnel.e2e.ts.
        EASIER_OPERATOR_EMAILS: "e2e-operator@acme.com",
      },
    },
    {
      command: `bunx vite --port ${WEB_PORT} --strictPort`,
      url: WEB_URL,
      reuseExistingServer: !process.env["CI"],
      timeout: 60_000,
      env: { VITE_API_URL: API_URL },
    },
  ],
});
