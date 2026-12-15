import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createRoot } from "solid-js";
import type { AppSummary, UserSummary } from "../apps.ts";

// The store only needs `notify` from ui.tsx, which is Solid JSX that bun can't compile here.
mock.module("./ui.tsx", () => ({
  notify: { ok: () => 0, err: () => 0, info: () => 0, update: () => {} },
}));
const { createDashboardStore } = await import("./store.ts");

const realFetch = globalThis.fetch;
const g = globalThis as Record<string, unknown>;
const realWindow = g["window"];
const realDocument = g["document"];

const user = { id: "u1", email: "maker@acme.com" } as unknown as UserSummary;
const REPO = { id: 12, full_name: "acme/docs" };
const app = (over: Partial<AppSummary> = {}) => ({ id: "app_1", slug: "docs", owner_email: user.email, ...over }) as AppSummary;

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

/** A fake control plane: records every call, and answers each with what `handle` says (a Response, or throws for a network error). */
function fakeApi(handle: (call: Call) => Response | undefined) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const call = { method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    if (path === "/v1/me") return Response.json({ user });
    if (path === "/v1/apps" && call.method === "GET") return Response.json({ apps: [] });
    if (path === "/v1/approvals") return Response.json({ approvals: [] });
    calls.push(call);
    return handle(call) ?? Response.json({ error: "unexpected" }, { status: 500 });
  }) as typeof fetch;
  return calls;
}

const networkDown = (): never => {
  throw new TypeError("Failed to fetch");
};

function withStore<T>(run: (store: ReturnType<typeof createDashboardStore>) => Promise<T>): Promise<T> {
  return createRoot(async (dispose) => {
    try {
      return await run(createDashboardStore(user, { onSignedOut: () => {} }));
    } finally {
      dispose();
    }
  });
}

beforeEach(() => {
  g["window"] = { addEventListener: () => {}, removeEventListener: () => {} };
  g["document"] = { visibilityState: "hidden" };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  g["window"] = realWindow;
  g["document"] = realDocument;
});

const link = (over: Record<string, unknown> = {}) => ({ repository_id: 12, full_name: "acme/docs", branch: "main", ...over });
const puts = (calls: readonly Call[]) => calls.filter((c) => c.method === "PUT");
const creates = (calls: readonly Call[]) => calls.filter((c) => c.method === "POST");

describe("createFromGithub", () => {
  test("creates the app, links it, and expects its first deploy", async () => {
    const calls = fakeApi((c) => {
      if (c.method === "POST") return Response.json({ app: app(), created: true }, { status: 201 });
      if (c.method === "PUT") return Response.json({ link: link(), queued: 1 }, { status: 202 });
    });
    await withStore(async (store) => {
      const steps: string[] = [];
      const result = await store.createFromGithub("docs", REPO, "main", null, (s) => steps.push(s));
      expect(result).toEqual({ ok: true, app: app() });
      expect(steps).toEqual(["creating", "linking"]);
      expect(store.githubDeployUntil("app_1")).toBeGreaterThan(Date.now());
    });
    expect(puts(calls).map((c) => c.body)).toEqual([{ repository_id: 12, branch: "main" }]);
  });

  test("refuses a name that is already one of your apps (200, not 201) without linking", async () => {
    const calls = fakeApi((c) => {
      if (c.method === "POST") return Response.json({ app: app(), created: false }, { status: 200 });
    });
    await withStore(async (store) => {
      const result = await store.createFromGithub("docs", REPO, "main", null);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.app).toBeUndefined();
      expect(result.problem.field).toBe("name");
      expect(result.problem.fix).toContain("shared with you");
      expect(result.problem.fix).toContain("empty app a previous try created");
    });
    expect(puts(calls)).toEqual([]);
  });

  test("queued 0 is not a success: the app is linked, nothing deployed, the branch is the problem", async () => {
    fakeApi((c) => {
      if (c.method === "POST") return Response.json({ app: app(), created: true }, { status: 201 });
      if (c.method === "PUT") return Response.json({ link: link({ branch: "typo" }), queued: 0 }, { status: 202 });
    });
    await withStore(async (store) => {
      const result = await store.createFromGithub("docs", REPO, "typo", null);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.app).toEqual(app());
      expect(result.state).toBe("linked");
      expect(result.problem.field).toBe("branch");
      expect(result.problem.fix).toContain("“typo” doesn't exist on GitHub or has no commits");
      expect(result.problem.fix).toContain("The app is linked to the repository but nothing was deployed");
      // Nothing is on its way, so the app's page must not promise a deploy.
      expect(store.githubDeployUntil("app_1")).toBeUndefined();
    });
  });

  test("a failed link keeps the app, and the retry skips creating it", async () => {
    let refused = true;
    const calls = fakeApi((c) => {
      if (c.method === "POST") return Response.json({ app: app(), created: true }, { status: 201 });
      if (c.method === "PUT" && refused) return Response.json({ error: "github_access_lost", message: "read only" }, { status: 403 });
      if (c.method === "PUT") return Response.json({ link: link(), queued: 1 }, { status: 202 });
      if (c.method === "GET") return Response.json({ link: null });
    });
    await withStore(async (store) => {
      const first = await store.createFromGithub("docs", REPO, "main", null);
      expect(first.ok).toBe(false);
      if (first.ok) return;
      expect(first.app).toEqual(app());
      expect(first.state).toBe("unlinked");
      expect(first.problem.title).toContain("write access");

      refused = false;
      const retry = await store.createFromGithub("docs", REPO, "main", first.app ?? null);
      expect(retry).toEqual({ ok: true, app: app() });
    });
    expect(creates(calls)).toHaveLength(1);
    expect(puts(calls)).toHaveLength(2);
  });

  test("a retry after queued 0 re-links the same app with the corrected branch", async () => {
    let queued = 0;
    const calls = fakeApi((c) => {
      if (c.method === "POST") return Response.json({ app: app(), created: true }, { status: 201 });
      if (c.method === "PUT") return Response.json({ link: link(), queued }, { status: 202 });
      if (c.method === "GET") return Response.json({ link: link({ branch: "typo" }) });
    });
    await withStore(async (store) => {
      const first = await store.createFromGithub("docs", REPO, "typo", null);
      expect(first.ok).toBe(false);
      queued = 1;
      const retry = await store.createFromGithub("docs", REPO, "main", first.ok ? null : (first.app ?? null));
      expect(retry.ok).toBe(true);
    });
    expect(creates(calls)).toHaveLength(1);
    expect(puts(calls).map((c) => c.body)).toEqual([
      { repository_id: 12, branch: "typo" },
      { repository_id: 12, branch: "main" },
    ]);
  });

  test("a retry never replaces a link to a different repository", async () => {
    const calls = fakeApi((c) => {
      if (c.method === "GET") return Response.json({ link: link({ repository_id: 99, full_name: "acme/other" }) });
    });
    await withStore(async (store) => {
      const result = await store.createFromGithub("docs", REPO, "main", app());
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.state).toBe("linked");
      expect(result.problem.title).toContain("acme/other");
      expect(result.problem.action?.href).toBe("/apps/app_1?tab=settings");
    });
    expect(puts(calls)).toEqual([]);
  });

  test("a retry whose current link can't be read doesn't guess", async () => {
    const calls = fakeApi((c) => {
      if (c.method === "GET") return Response.json({ error: "boom" }, { status: 500 });
    });
    await withStore(async (store) => {
      const result = await store.createFromGithub("docs", REPO, "main", app());
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.state).toBe("unknown");
    });
    expect(puts(calls)).toEqual([]);
  });

  describe("a lost answer to the link request", () => {
    const lost = (current: () => Response) =>
      fakeApi((c) => {
        if (c.method === "POST") return Response.json({ app: app(), created: true }, { status: 201 });
        if (c.method === "PUT") return networkDown();
        if (c.method === "GET") return current();
      });

    test("linked to the chosen repository: it went through, deploy unconfirmed", async () => {
      lost(() => Response.json({ link: link() }));
      await withStore(async (store) => {
        expect(await store.createFromGithub("docs", REPO, "main", null)).toEqual({ ok: true, app: app() });
        // Linked, but a queued deploy is not confirmed: no "Deploying…" expectation.
        expect(store.githubDeployUntil("app_1")).toBeUndefined();
      });
    });

    test("not linked at all: nothing went through, so retrying is safe", async () => {
      lost(() => Response.json({ link: null }));
      await withStore(async (store) => {
        const result = await store.createFromGithub("docs", REPO, "main", null);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.state).toBe("unlinked");
        expect(result.app).toEqual(app());
      });
    });

    test("linked to another repository: says so, never 'created without a repository'", async () => {
      lost(() => Response.json({ link: link({ repository_id: 99, full_name: "acme/other" }) }));
      await withStore(async (store) => {
        const result = await store.createFromGithub("docs", REPO, "main", null);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.state).toBe("linked");
        expect(result.problem.fix).toContain("still linked to acme/other@main");
        expect(result.problem.fix).not.toContain("without a repository");
      });
    });

    test("the link can't be read either: the outcome is unknown", async () => {
      lost(() => Response.json({ error: "boom" }, { status: 500 }));
      await withStore(async (store) => {
        const result = await store.createFromGithub("docs", REPO, "main", null);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.state).toBe("unknown");
      });
    });
  });

  describe("a PUT that isn't a clean 202 re-reads the link", () => {
    test("403 after a queued-0 link: still linked to the previous branch", async () => {
      let puts = 0;
      const calls = fakeApi((c) => {
        if (c.method === "POST") return Response.json({ app: app(), created: true }, { status: 201 });
        if (c.method === "PUT") {
          puts += 1;
          return puts === 1
            ? Response.json({ link: link({ branch: "typo" }), queued: 0 }, { status: 202 })
            : Response.json({ error: "github_access_lost" }, { status: 403 });
        }
        if (c.method === "GET") return Response.json({ link: link({ branch: "typo" }) });
      });
      await withStore(async (store) => {
        const first = await store.createFromGithub("docs", REPO, "typo", null);
        expect(first.ok).toBe(false);
        expect(store.githubDeployUntil("app_1")).toBeUndefined();
        const result = await store.createFromGithub("docs", REPO, "main", app());
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.state).toBe("linked");
        expect(result.problem.fix).toContain("still linked to acme/docs@typo");
        expect(store.githubDeployUntil("app_1")).toBeUndefined();
      });
      expect(calls.filter((c) => c.method === "GET" && c.path.endsWith("/github")).length).toBeGreaterThan(0);
    });

    test("a 403 with no link: created without a repository", async () => {
      fakeApi((c) => {
        if (c.method === "POST") return Response.json({ app: app(), created: true }, { status: 201 });
        if (c.method === "PUT") return Response.json({ error: "github_access_lost" }, { status: 403 });
        if (c.method === "GET") return Response.json({ link: null });
      });
      await withStore(async (store) => {
        const result = await store.createFromGithub("docs", REPO, "main", null);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.state).toBe("unlinked");
      });
    });

    test("502: the link is re-read, and a matching link is success without a deploy expectation", async () => {
      const calls = fakeApi((c) => {
        if (c.method === "POST") return Response.json({ app: app(), created: true }, { status: 201 });
        if (c.method === "PUT") return Response.json({ error: "bad_gateway" }, { status: 502 });
        if (c.method === "GET") return Response.json({ link: link() });
      });
      await withStore(async (store) => {
        expect(await store.createFromGithub("docs", REPO, "main", null)).toEqual({ ok: true, app: app() });
        expect(store.githubDeployUntil("app_1")).toBeUndefined();
      });
      expect(calls.some((c) => c.method === "GET" && c.path === "/v1/apps/app_1/github")).toBe(true);
      expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1);
    });

    test("an unreadable link after a 502 is an unknown outcome", async () => {
      fakeApi((c) => {
        if (c.method === "POST") return Response.json({ app: app(), created: true }, { status: 201 });
        if (c.method === "PUT") return Response.json({ error: "bad_gateway" }, { status: 502 });
        if (c.method === "GET") return Response.json({ error: "boom" }, { status: 500 });
      });
      await withStore(async (store) => {
        const result = await store.createFromGithub("docs", REPO, "main", null);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.state).toBe("unknown");
      });
    });
  });

  test("clearGithubDeploy (unlink) drops the deploy expectation", async () => {
    fakeApi((c) => {
      if (c.method === "POST") return Response.json({ app: app(), created: true }, { status: 201 });
      if (c.method === "PUT") return Response.json({ link: link(), queued: 1 }, { status: 202 });
    });
    await withStore(async (store) => {
      await store.createFromGithub("docs", REPO, "main", null);
      expect(store.githubDeployUntil("app_1")).toBeGreaterThan(Date.now());
      store.clearGithubDeploy("app_1");
      expect(store.githubDeployUntil("app_1")).toBeUndefined();
    });
  });
});
