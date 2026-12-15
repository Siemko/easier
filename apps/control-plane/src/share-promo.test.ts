import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  renderCheckInboxPage,
  renderLoginPage,
  renderMagicConfirmPage,
  renderRequestAccessPage,
} from "./auth-pages.ts";
import { createControlPlaneHandler } from "./server.ts";
import { parseSharePromo, sharePromoTarget } from "./share-promo.ts";
import { IapSseHub } from "./sse.ts";
import { ControlPlaneStore } from "./store/index.ts";

const login = (promo?: boolean) =>
  renderLoginPage({ appSlug: "kpis", appId: "app_1", returnTo: "/", iapState: "", google: false, devAuth: false, promo });

describe("the Shared with Easier line", () => {
  test("is on every page a shared app's visitor passes through, linking to /go/easier by placement", () => {
    const pages = {
      signin: login(true),
      inbox: renderCheckInboxPage({ email: "a@b.co", appSlug: "kpis", promo: true }),
      confirm: renderMagicConfirmPage({ email: "a@b.co", token: "t", appSlug: "kpis", promo: true }),
      "request-access": renderRequestAccessPage({
        appSlug: "kpis",
        appId: "app_1",
        ownerEmail: "o@b.co",
        userEmail: "a@b.co",
        promo: true,
      }),
    };
    for (const [from, html] of Object.entries(pages)) {
      expect(html).toContain(`href="/go/easier?from=${from}"`);
      expect(html).toContain("Deploy and share your own app");
      // A new tab: the visitor keeps their sign-in.
      expect(html).toContain('target="_blank" rel="noopener noreferrer"');
    }
  });

  test("is off when the promo is off, and on a dashboard sign-in (no app)", () => {
    expect(login(false)).not.toContain("/go/easier");
    expect(login()).not.toContain("/go/easier");
    expect(renderMagicConfirmPage({ email: "a@b.co", token: "t", promo: true })).not.toContain("/go/easier");
  });

  test("EASIER_SHARE_PROMO is on unless set to off, false or 0", () => {
    expect([undefined, "", "on", "true"].map(parseSharePromo)).toEqual([true, true, true, true]);
    expect(["off", "OFF", " false ", "0"].map(parseSharePromo)).toEqual([false, false, false, false]);
  });

  test("the landing link is tagged with the placement", () => {
    expect(sharePromoTarget("https://www.easier.sh", "starting")).toBe(
      "https://www.easier.sh/?utm_source=easier-app&utm_medium=share&utm_content=starting",
    );
  });
});

describe("GET /go/easier", () => {
  let dir: string;
  let store: ControlPlaneStore;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "easier-share-promo-"));
    store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("the served sign-in page carries the line, and doesn't with the promo off", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "kpis");
    const page = async (sharePromo?: boolean) => {
      const handle = createControlPlaneHandler(store, new IapSseHub(store.db), {
        iapPort: 8080,
        webOrigin: "https://www.easier.sh",
        ...(sharePromo === undefined ? {} : { sharePromo }),
      });
      return (await handle(new Request(`http://localhost:4000/auth/authorize?app=${app.id}&return_to=/`))).text();
    };
    expect(await page()).toContain('href="/go/easier?from=signin"');
    expect(await page(false)).not.toContain("/go/easier");
  });

  test("redirects to the web app by placement, with no Referer and nothing cached; unknown placements stay unknown", async () => {
    const handle = createControlPlaneHandler(store, new IapSseHub(store.db), {
      iapPort: 8080,
      webOrigin: "https://www.easier.sh",
    });
    const res = await handle(new Request("http://localhost:4000/go/easier?from=signin"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "https://www.easier.sh/?utm_source=easier-app&utm_medium=share&utm_content=signin",
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");

    const odd = await handle(new Request("http://localhost:4000/go/easier?from=%3Cscript%3E"));
    expect(odd.headers.get("location")).toEndWith("utm_content=unknown");
  });
});
