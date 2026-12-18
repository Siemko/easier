import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore, DomainError, type UserRecord } from "./index.ts";
import { isReservedSlug, RESERVED_SLUGS } from "./records.ts";

const LIST = [
  "www", "api", "app", "apps", "auth", "login", "signin", "sign-in", "signup", "account", "accounts", "admin",
  "dashboard", "console", "support", "help", "status", "docs", "mail", "email", "billing", "security", "abuse",
  "oauth", "sso", "id", "identity", "easier", "static", "assets", "cdn",
  "logout", "log-out", "register", "sign-up", "log-in", "verify", "password", "reset",
];

let dir: string;
let store: ControlPlaneStore;
let alice: UserRecord;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-reserved-slugs-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  alice = await store.users.upsert("alice@acme.com");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const refusal = async (run: () => Promise<unknown>) => {
  const err = await run().then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(DomainError);
  return err as DomainError;
};

describe("reserved app names", () => {
  test("the list is the one the sign-in pages are protected with", () => {
    expect([...RESERVED_SLUGS].sort()).toEqual([...LIST].sort());
    expect(isReservedSlug("pr-7-login")).toBe(false);
    expect(isReservedSlug("logins")).toBe(false);
    expect(isReservedSlug("my-docs")).toBe(false);
  });

  test("no new app takes one: not as typed, and not after slugify", async () => {
    for (const name of LIST) {
      const err = await refusal(() => store.apps.createOrGet(alice, name));
      expect(err).toMatchObject({ code: "name_reserved", status: 400 });
    }
    for (const name of ["Login", " AUTH ", "Sign In", "sign_in", "API!", "www."]) {
      expect((await refusal(() => store.apps.createOrGet(alice, name))).code).toBe("name_reserved");
    }
    expect(await store.apps.getBySlug("login")).toBeNull();
  });

  test("a rename to one is refused, whatever the app's own name was", async () => {
    const { app } = await store.apps.createOrGet(alice, "my-board");
    for (const name of ["admin", "Sign-In", "console"]) {
      expect((await refusal(() => store.apps.rename(app.id, name, alice))).code).toBe("name_reserved");
    }
    expect((await store.apps.getById(app.id))!.slug).toBe("my-board");
  });

  test("an app that already has one keeps it: asked for again it is answered, renaming away works, and it can't come back", async () => {
    const bob = await store.users.upsert("bob@acme.com");
    const { app } = await store.apps.createOrGet(bob, "legacy-docs");
    // As an older release named it.
    await store.db.run("UPDATE apps SET slug = 'support', hostname = 'support.localhost' WHERE id = ?", app.id);

    const again = await store.apps.createOrGet(bob, "support");
    expect(again.created).toBe(false);
    expect(again.app.id).toBe(app.id);
    // Not a change of name: allowed (and nothing else about it is reserved).
    expect((await store.apps.rename(app.id, "support", bob)).slug).toBe("support");

    const renamed = await store.apps.rename(app.id, "customer-help", bob);
    expect(renamed.slug).toBe("customer-help");
    expect((await refusal(() => store.apps.rename(app.id, "support", bob))).code).toBe("name_reserved");
  });

  test("a deleted app's reserved name is not released to a new app either", async () => {
    const carol = await store.users.upsert("carol@acme.com");
    const { app } = await store.apps.createOrGet(carol, "was-status");
    await store.db.run("UPDATE apps SET slug = 'status', hostname = 'status.localhost' WHERE id = ?", app.id);
    await store.apps.delete(app.id, carol);
    expect((await refusal(() => store.apps.createOrGet(carol, "status"))).code).toBe("name_reserved");
  });

  test("names built around them are fine: a PR preview's, a template's random one", async () => {
    const dave = await store.users.upsert("dave@acme.com");
    for (const name of ["pr-12-api", "pr-3-login", "api-2", "login-app", "docs-site", "a-id"]) {
      expect((await store.apps.createOrGet(dave, name, undefined, { preview: name.startsWith("pr-") })).created).toBe(true);
    }
  });
});
