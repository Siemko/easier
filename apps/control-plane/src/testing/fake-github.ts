import { generateKeyPairSync, randomBytes } from "node:crypto";
import { compactVerify, importSPKI } from "jose";
import type { DeployFiles } from "../files.ts";
import type { GithubAppConfig } from "../github-app.ts";
import { createZip } from "../zip.ts";

export const FAKE_GITHUB_WEB = "https://github.test";
/** GitHub Enterprise's layout (`<web>/api/v3`): @octokit/oauth-methods derives the OAuth endpoints' origin from it. */
export const FAKE_GITHUB_API = `${FAKE_GITHUB_WEB}/api/v3`;
const APP_ID = 4711;
const CLIENT_ID = "Iv23liFakeClientId";
const CLIENT_SECRET = "fake-client-secret-0123456789abcdef";
const WEBHOOK_SECRET = "fake-webhook-secret-0123456789";

export interface FakeRepo {
  readonly id: number;
  readonly installationId: number;
  readonly fullName: string;
  readonly private: boolean;
  readonly defaultBranch: string;
  /** The files at each ref (a branch name or a commit SHA). */
  readonly refs: Map<string, DeployFiles>;
}

interface FakeUser {
  readonly id: number;
  readonly login: string;
  /** The installations the user can access, with the repositories they can access in each. */
  readonly access: Map<number, number[]>;
}

export interface FakeComment {
  readonly id: number;
  readonly repo: string;
  readonly issue: number;
  body: string;
  readonly login: string;
}

/**
 * A fake GitHub behind the App client's custom fetch: App JWT → installation tokens (the JWT's RS256 signature is
 * checked against the App's public key), the user-to-server OAuth web flow, the user's installations and
 * repositories, zip archives, collaborator permissions and issue comments. Installation tokens only work for their
 * installation and the repositories they were minted for.
 */
export class FakeGithub {
  readonly users = new Map<string, FakeUser>();
  readonly repos = new Map<number, FakeRepo>();
  /** `<repo id>:<login>` → permission (absent: `none`, 404 for unknown logins). */
  readonly permissions = new Map<string, string>();
  readonly comments = new Map<number, FakeComment>();
  readonly tokenMints: Array<{ readonly installationId: number; readonly repositoryIds: readonly number[] }> = [];
  readonly zipRequests: Array<{ readonly repo: string; readonly ref: string }> = [];
  /** Every request, as `METHOD path`. */
  readonly calls: string[] = [];
  private readonly tokens = new Map<string, { installationId: number; repositoryIds: readonly number[] }>();
  private readonly userTokens = new Map<string, string>();
  private readonly codes = new Map<string, { login: string; redirectUri: string }>();
  private nextCommentId = 9000;
  private readonly publicKeyPem: string;
  /** The App's private key as GitHub downloads it (PKCS#1). */
  readonly privateKeyPem: string;

  constructor() {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    this.privateKeyPem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  }

  /** `EASIER_GITHUB_APP` as an operator would store it. */
  secretJson(): string {
    return JSON.stringify({
      app_id: APP_ID,
      slug: "easier-test",
      private_key: this.privateKeyPem,
      webhook_secret: WEBHOOK_SECRET,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
  }

  /** The parsed config pointed at this fake. */
  withFake(config: GithubAppConfig): GithubAppConfig {
    return { ...config, apiBaseUrl: FAKE_GITHUB_API, webBaseUrl: FAKE_GITHUB_WEB, fetch: this.fetch };
  }

  addUser(login: string, id: number): FakeUser {
    const user = { id, login, access: new Map<number, number[]>() };
    this.users.set(login, user);
    return user;
  }

  addRepo(repo: Omit<FakeRepo, "refs">, files: DeployFiles = { "index.html": new TextEncoder().encode("<h1>hi</h1>") }): FakeRepo {
    const full = { ...repo, refs: new Map<string, DeployFiles>([[repo.defaultBranch, files]]) };
    this.repos.set(repo.id, full);
    return full;
  }

  /** Gives the user access to the repository through its installation (and, by default, `write` permission). */
  grant(login: string, repoId: number, permission = "write"): void {
    const user = this.users.get(login)!;
    const repo = this.repos.get(repoId)!;
    user.access.set(repo.installationId, [...(user.access.get(repo.installationId) ?? []), repoId]);
    this.permissions.set(`${repoId}:${login}`, permission);
  }

  /** The user approves the authorization at `authorizeUrl` (our redirect): the callback URL GitHub sends them to. */
  consent(authorizeUrl: string, login: string): string {
    const req = new URL(authorizeUrl);
    if (req.origin + req.pathname !== `${FAKE_GITHUB_WEB}/login/oauth/authorize`) throw new Error(`not an authorize URL: ${authorizeUrl}`);
    if (req.searchParams.get("client_id") !== CLIENT_ID) throw new Error("wrong client_id");
    const code = randomBytes(8).toString("hex");
    const redirectUri = req.searchParams.get("redirect_uri")!;
    this.codes.set(code, { login, redirectUri });
    const callback = new URL(redirectUri);
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", req.searchParams.get("state") ?? "");
    return callback.toString();
  }

  /** A code GitHub issued to `login` for the callback, without a matching authorize request (an attacker's own). */
  issueCode(login: string, redirectUri: string): string {
    const code = randomBytes(8).toString("hex");
    this.codes.set(code, { login, redirectUri });
    return code;
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization") ?? "";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    this.calls.push(`${method} ${url.pathname.replace(/^\/api\/v3(?=\/)/, "")}`);
    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    const notFound = () => json({ message: "Not Found" }, 404);
    const path = url.pathname.replace(/^\/api\/v3(?=\/)/, "");
    let m: RegExpMatchArray | null;

    if (method === "POST" && url.origin === FAKE_GITHUB_WEB && path === "/login/oauth/access_token") {
      const grant = this.codes.get(String(body["code"]));
      this.codes.delete(String(body["code"]));
      if (!grant || body["client_id"] !== CLIENT_ID || body["client_secret"] !== CLIENT_SECRET) {
        return json({ error: "bad_verification_code" });
      }
      if (body["redirect_uri"] !== undefined && body["redirect_uri"] !== grant.redirectUri) {
        return json({ error: "redirect_uri_mismatch" });
      }
      const token = `ghu_${randomBytes(8).toString("hex")}`;
      this.userTokens.set(token, grant.login);
      return json({ access_token: token, token_type: "bearer", scope: "" });
    }
    if (!url.href.startsWith(`${FAKE_GITHUB_API}/`)) return notFound();

    if (method === "POST" && (m = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/))) {
      if (!(await this.validJwt(auth.replace(/^bearer /i, "")))) return json({ message: "Bad credentials" }, 401);
      const installationId = Number(m[1]);
      const repositoryIds = (body["repository_ids"] as number[] | undefined) ?? [];
      if (repositoryIds.some((id) => this.repos.get(id)?.installationId !== installationId)) return json({ message: "no" }, 422);
      const token = `ghs_${randomBytes(8).toString("hex")}`;
      this.tokens.set(token, { installationId, repositoryIds });
      this.tokenMints.push({ installationId, repositoryIds });
      return json({
        token,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        permissions: { contents: "read", pull_requests: "write", metadata: "read" },
        repository_selection: "selected",
        repositories: repositoryIds.map((id) => ({ id, name: this.repos.get(id)!.fullName.split("/")[1] })),
      });
    }

    const login = this.userTokens.get(auth.replace(/^token /i, ""));
    if (method === "GET" && path === "/user") {
      const user = login ? this.users.get(login) : undefined;
      return user ? json({ id: user.id, login: user.login }) : json({ message: "Bad credentials" }, 401);
    }
    if (method === "GET" && path === "/user/installations") {
      const user = login ? this.users.get(login) : undefined;
      if (!user) return json({ message: "Bad credentials" }, 401);
      const ids = [...user.access.keys()];
      return json({ total_count: ids.length, installations: page(ids, url).map((id) => ({ id })) });
    }
    if (method === "GET" && (m = path.match(/^\/user\/installations\/(\d+)\/repositories$/))) {
      const user = login ? this.users.get(login) : undefined;
      if (!user) return json({ message: "Bad credentials" }, 401);
      const ids = user.access.get(Number(m[1]));
      if (!ids) return notFound();
      const repos = page(ids, url).map((id) => {
        const r = this.repos.get(id)!;
        return { id: r.id, full_name: r.fullName, private: r.private, default_branch: r.defaultBranch };
      });
      return json({ total_count: ids.length, repositories: repos });
    }

    // Installation-token endpoints: the token must reach the addressed repository.
    const m2 = path.match(/^\/repos\/([^/]+)\/([^/]+)\/(.*)$/);
    if (!m2) return notFound();
    const fullName = `${m2[1]}/${m2[2]}`;
    const repo = [...this.repos.values()].find((r) => r.fullName === fullName);
    const token = this.tokens.get(auth.replace(/^token /i, ""));
    if (!repo || !token || token.installationId !== repo.installationId || !token.repositoryIds.includes(repo.id)) {
      return notFound();
    }
    const rest = m2[3]!;
    if (method === "GET" && (m = rest.match(/^zipball\/(.+)$/))) {
      const ref = decodeURIComponent(m[1]!);
      this.zipRequests.push({ repo: fullName, ref });
      const files = repo.refs.get(ref);
      if (!files) return notFound();
      // GitHub's archives put everything in one `<owner>-<repo>-<sha>/` folder.
      const root = `${fullName.replace("/", "-")}-${ref.slice(0, 7)}`;
      const zip = createZip(Object.fromEntries(Object.entries(files).map(([p, b]) => [`${root}/${p}`, b])));
      return new Response(zip, { headers: { "content-type": "application/zip", "content-length": String(zip.byteLength) } });
    }
    if (method === "GET" && (m = rest.match(/^collaborators\/([^/]+)\/permission$/))) {
      const user = this.users.get(decodeURIComponent(m[1]!));
      if (!user) return notFound();
      return json({ permission: this.permissions.get(`${repo.id}:${user.login}`) ?? "none", user: { id: user.id, login: user.login } });
    }
    if ((m = rest.match(/^issues\/(\d+)\/comments$/))) {
      const issue = Number(m[1]);
      if (method === "GET") {
        const list = [...this.comments.values()].filter((c) => c.repo === fullName && c.issue === issue);
        return json(page(list, url).map((c) => ({ id: c.id, body: c.body, user: { login: c.login } })));
      }
      if (method === "POST") {
        const comment = { id: this.nextCommentId++, repo: fullName, issue, body: String(body["body"]), login: "easier-test[bot]" };
        this.comments.set(comment.id, comment);
        return json({ id: comment.id, body: comment.body }, 201);
      }
    }
    if (method === "PATCH" && (m = rest.match(/^issues\/comments\/(\d+)$/))) {
      const comment = this.comments.get(Number(m[1]));
      if (!comment || comment.repo !== fullName) return notFound();
      comment.body = String(body["body"]);
      return json({ id: comment.id, body: comment.body });
    }
    return notFound();
  }) as typeof fetch;

  /** Whether `jwt` is an App JWT: RS256, signed with the App's private key, issued for the App and unexpired. */
  private async validJwt(jwt: string): Promise<boolean> {
    try {
      const { payload, protectedHeader } = await compactVerify(jwt, await importSPKI(this.publicKeyPem, "RS256"));
      const claims = JSON.parse(new TextDecoder().decode(payload)) as { iss?: unknown; exp?: number };
      return protectedHeader.alg === "RS256" && String(claims.iss) === String(APP_ID) && (claims.exp ?? 0) * 1000 > Date.now();
    } catch {
      return false;
    }
  }
}

function page<T>(items: readonly T[], url: URL): T[] {
  const perPage = Number(url.searchParams.get("per_page") ?? 30);
  const n = Number(url.searchParams.get("page") ?? 1);
  return items.slice((n - 1) * perPage, n * perPage);
}

export const FAKE_WEBHOOK_SECRET = WEBHOOK_SECRET;
