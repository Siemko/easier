import { createPrivateKey } from "node:crypto";
import { createAppAuth } from "@octokit/auth-app";
import { exchangeWebFlowCode, getWebFlowAuthorizationUrl } from "@octokit/oauth-methods";
import { request as octokitRequest } from "@octokit/request";
import { verify as verifyWebhookSignature } from "@octokit/webhooks-methods";
import { DomainError } from "./errors.ts";
import { formatBytes } from "./limits.ts";

/**
 * The GitHub App Easier deploys from (docs/operations/github-app.md). `EASIER_GITHUB_APP`, one JSON secret:
 * `{"app_id","slug","private_key","webhook_secret","client_id","client_secret"}`.
 */
export interface GithubAppConfig {
  readonly appId: number;
  /** The App's URL name (`github.com/apps/<slug>`); its bot comments as `<slug>[bot]`. */
  readonly slug: string;
  /** PKCS#8 PEM (GitHub's PKCS#1 download is converted when parsed). */
  readonly privateKey: string;
  readonly webhookSecret: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** Another API, web origin and fetch (tests); GitHub.com and the global fetch otherwise. */
  readonly apiBaseUrl?: string;
  readonly webBaseUrl?: string;
  readonly fetch?: typeof fetch;
  /** How long an archive download may take, redirect and body included (tests shorten it). */
  readonly downloadTimeoutMs?: number;
  /** How long any other API call made for an installation may take, its token's request included (tests shorten it). */
  readonly apiTimeoutMs?: number;
}

const str = (o: Record<string, unknown>, key: string) => (typeof o[key] === "string" ? (o[key] as string).trim() : "");

/**
 * Parses `EASIER_GITHUB_APP`. Unset or empty: GitHub deploys are off. Throws when it is set but malformed (the control
 * plane refuses to start). The private key may be GitHub's download as is (PKCS#1, `BEGIN RSA PRIVATE KEY`) or PKCS#8;
 * the JWT library signs with WebCrypto, which only takes PKCS#8, so it is converted here (node:crypto, no hand-rolled
 * parsing) and checked to be an RSA key.
 */
export function parseGithubAppConfig(raw: string | undefined): GithubAppConfig | null {
  if (!raw || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      'must be JSON: {"app_id":…,"slug":"…","private_key":"-----BEGIN…","webhook_secret":"…","client_id":"…","client_secret":"…"}',
    );
  }
  const o = (parsed ?? {}) as Record<string, unknown>;
  const appId = typeof o["app_id"] === "number" ? o["app_id"] : Number(str(o, "app_id"));
  if (!Number.isSafeInteger(appId) || appId <= 0) throw new Error("app_id must be the App's numeric id");
  const slug = str(o, "slug");
  if (!/^[a-z0-9][a-z0-9-]{0,38}$/.test(slug)) throw new Error("slug must be the App's URL name (github.com/apps/<slug>)");
  const webhookSecret = str(o, "webhook_secret");
  if (webhookSecret.length < 16) throw new Error("webhook_secret must be at least 16 characters");
  const clientId = str(o, "client_id");
  if (!/^Iv[0-9A-Za-z.]+$/.test(clientId)) throw new Error("client_id must be the App's client id (Iv…)");
  const clientSecret = str(o, "client_secret");
  if (clientSecret.length < 20) throw new Error("client_secret is missing");
  let privateKey: string;
  try {
    const key = createPrivateKey(str(o, "private_key").replace(/\\n/g, "\n"));
    if (key.asymmetricKeyType !== "rsa") throw new Error("not RSA");
    privateKey = key.export({ type: "pkcs8", format: "pem" }).toString();
  } catch {
    throw new Error("private_key must be the App's RSA private key (the .pem GitHub downloads)");
  }
  return { appId, slug, privateKey, webhookSecret, clientId, clientSecret };
}

/** A repository the signed-in GitHub user can reach through one of the App's installations. */
export interface GithubRepository {
  readonly id: number;
  readonly installationId: number;
  /** `owner/name` when listed (it changes with renames; `id` doesn't). */
  readonly fullName: string;
  readonly private: boolean;
  readonly defaultBranch: string;
}

/** What GitHub says the user who completed the authorization can reach (`GET /user/installations/…`). */
export interface GithubUserAccess {
  readonly user: { readonly id: number; readonly login: string };
  readonly repositories: readonly GithubRepository[];
  /** More repositories than `MAX_REPOSITORIES` were reachable; the rest aren't recorded. */
  readonly truncated: boolean;
}

/** A repository as GitHub describes it now (`GET /repositories/{id}`, with the installation's token). */
export interface GithubRepositoryInfo {
  readonly id: number;
  readonly fullName: string;
  readonly private: boolean;
  readonly defaultBranch: string;
}

/**
 * Whether a repository permission lets its holder deploy the repository: `admin` or `write`. This is the legacy
 * `permission` field of `GET /repos/{repo}/collaborators/{user}/permission`, where GitHub reports `maintain` as `write`
 * and `triage` as `read`.
 */
export const canDeployWith = (permission: string) => permission === "admin" || permission === "write";

/** The most repositories one connection records. */
export const MAX_REPOSITORIES = 1_000;
const PER_PAGE = 100;

/** A repository as an installation's API calls address it: its installation, id and current `owner/name`. */
export interface InstallationRepo {
  readonly installationId: number;
  readonly repoId: number;
  readonly fullName: string;
}

export interface GithubApp {
  readonly slug: string;
  /** Where a person installs the App or changes which repositories it can see. */
  installUrl(): string;
  /** GitHub's user authorization page (user-to-server OAuth, web flow) for a connect flow with `state`. */
  authorizeUrl(state: string, redirectUri: string): string;
  /** Whether `signature` (`X-Hub-Signature-256`) is the App's webhook secret's HMAC of `body` (constant time). */
  verifyWebhook(body: string, signature: string): Promise<boolean>;
  /**
   * Redeems an authorization's code for a user-to-server token, and lists what that user can reach through the App:
   * the installations they have access to and, in each, the repositories they can access. The token is used only here
   * and never stored. This is the only source of which installations and repositories belong to a person: an
   * `installation_id` in a redirect is never trusted (anyone can put any id in a URL).
   */
  userAccess(code: string, redirectUri: string): Promise<GithubUserAccess>;
  /**
   * The repository's source at `ref` (a commit SHA or branch) as a zip archive, at most `limit` bytes. GitHub answers
   * with a redirect to a signed download URL on another host; that URL is fetched without the installation token.
   */
  zipball(repo: InstallationRepo, ref: string, limit: number): Promise<Uint8Array>;
  /** The repository as GitHub describes it now, found by its id (null: GitHub doesn't know it, or the token can't reach it). */
  repository(repo: Omit<InstallationRepo, "fullName">): Promise<GithubRepositoryInfo | null>;
  /** The commit `branch` points at now (null: no such branch). */
  branchHead(repo: InstallationRepo, branch: string): Promise<string | null>;
  /** Pull request `number` as GitHub has it now: its head commit and whether it is open (null: no such PR). */
  pullRequest(
    repo: InstallationRepo,
    number: number,
  ): Promise<{ readonly headSha: string; readonly open: boolean } | null>;
  /**
   * The user's current permission on the repository (`none` when GitHub doesn't know them there), with the id GitHub
   * resolved `login` to (a login can be renamed and taken by someone else).
   */
  userPermission(repo: InstallationRepo, login: string): Promise<{ readonly permission: string; readonly userId: number }>;
  /**
   * Creates or updates the App's comment on issue/PR `number` that starts with `marker`: `commentId` when known (a
   * comment deleted meanwhile is created again), else the App's own comment found by its marker. Returns its id.
   */
  upsertComment(repo: InstallationRepo, number: number, marker: string, body: string, commentId: number): Promise<number>;
}

const status = (err: unknown) => (err as { status?: number } | null)?.status;

/** The default time limit of one archive download (the redirect, then the body). */
const DOWNLOAD_TIMEOUT_MS = 120_000;
/** The time limit of every other API call made with an installation token. */
const API_TIMEOUT_MS = 20_000;

/**
 * Whether a failure with no HTTP status is the network's: a timeout or abort, or fetch failing to connect or to read a
 * body (a TypeError from fetch, or a system error code such as ECONNRESET). Octokit reports its own network failures
 * with status 500; anything else without a status is our code's (an unexpected answer), not GitHub being unreachable.
 */
function isNetworkFailure(err: unknown): boolean {
  const e = err as { name?: unknown; message?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
  const name = String(e?.name ?? "");
  if (name === "TimeoutError" || name === "AbortError") return true;
  const code = e?.code ?? e?.cause?.code;
  if (typeof code === "string" && /^(E[A-Z]+|UND_ERR_\w+|Connection\w+|FailedToOpenSocket)$/.test(code)) return true;
  return name === "TypeError" && /fetch|network|socket|connect|terminated/i.test(String(e?.message ?? ""));
}

/**
 * A failed GitHub request (`what` it was for) as a DomainError, so the caller answers with it and a deploy's log says
 * why: GitHub down (5xx), rate limited (429, or a 403 with no requests left), a timeout or a network failure is
 * `github_unavailable` (503, try again later); any other refusal, and any other failure without a status (an answer we
 * didn't expect, say), is `github_request_failed` (502).
 */
export function githubFailure(err: unknown, what: string): unknown {
  if (err instanceof DomainError) return err;
  const code = status(err);
  const headers = (err as { response?: { headers?: Record<string, string | undefined> } } | null)?.response?.headers ?? {};
  const message = String((err as { message?: string } | null)?.message ?? "");
  const rateLimited =
    code === 429 || (code === 403 && (headers["x-ratelimit-remaining"] === "0" || /rate limit/i.test(message)));
  if ((code !== undefined && code >= 500) || rateLimited || (code === undefined && isNetworkFailure(err))) {
    return new DomainError(
      "github_unavailable",
      503,
      `GitHub didn't answer ${what}${rateLimited ? " (rate limited)" : ""}. Try again in a few minutes.`,
    );
  }
  if (code === undefined) {
    console.error(`[github] ${what} failed:`, err);
    return new DomainError("github_request_failed", 502, `Something went wrong ${what}.`);
  }
  return new DomainError("github_request_failed", 502, `GitHub refused ${what} (HTTP ${code}).`);
}

/** Runs one GitHub call, its failure turned into a DomainError (`githubFailure`). */
async function guarded<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw githubFailure(err, what);
  }
}

export function createGithubApp(config: GithubAppConfig): GithubApp {
  const apiBaseUrl = (config.apiBaseUrl ?? "https://api.github.com").replace(/\/$/, "");
  const webBaseUrl = (config.webBaseUrl ?? "https://github.com").replace(/\/$/, "");
  const request = octokitRequest.defaults({
    baseUrl: apiBaseUrl,
    headers: { "user-agent": "easier-control-plane", "x-github-api-version": "2022-11-28" },
    ...(config.fetch ? { request: { fetch: config.fetch } } : {}),
  });
  const apiTimeoutMs = config.apiTimeoutMs ?? API_TIMEOUT_MS;
  const baseFetch = config.fetch ?? fetch;
  // App JWT (RS256) → installation access tokens, cached by the library for 59 of their 60 minutes. Tokens are asked
  // for one repository at a time (`repositoryIds`): a token never reaches more of an installation than its job needs.
  // The token request has the same time limit as the API calls it serves (the library takes no signal of its own).
  const appAuth = createAppAuth({
    appId: config.appId,
    privateKey: config.privateKey,
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    request: request.defaults({
      request: {
        fetch: ((input: string | URL | Request, init?: RequestInit) => {
          const timeout = AbortSignal.timeout(apiTimeoutMs);
          return baseFetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
        }) as typeof fetch,
      },
    }),
  });
  const installationToken = async (repo: InstallationRepo) =>
    (await appAuth({ type: "installation", installationId: repo.installationId, repositoryIds: [repo.repoId] })).token;
  const asInstallation = async (repo: InstallationRepo) =>
    request.defaults({ headers: { authorization: `token ${await installationToken(repo)}` } });
  const split = (fullName: string) => {
    const [owner, name] = fullName.split("/");
    if (!owner || !name) throw new Error(`not owner/name: ${fullName}`);
    return { owner, repo: name };
  };
  const botLogin = `${config.slug}[bot]`;

  return {
    slug: config.slug,
    installUrl: () => `${webBaseUrl}/apps/${config.slug}/installations/new`,

    authorizeUrl: (state, redirectUri) =>
      getWebFlowAuthorizationUrl({
        clientType: "github-app",
        clientId: config.clientId,
        redirectUrl: redirectUri,
        state,
        allowSignup: false,
        request,
      }).url,

    async verifyWebhook(body, signature) {
      if (!body || !signature.startsWith("sha256=")) return false;
      return verifyWebhookSignature(config.webhookSecret, body, signature);
    },

    async userAccess(code, redirectUri) {
      const { authentication } = await exchangeWebFlowCode({
        clientType: "github-app",
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        code,
        redirectUrl: redirectUri,
        request,
      });
      const asUser = request.defaults({ headers: { authorization: `token ${authentication.token}` } });
      const { data: user } = await asUser("GET /user");
      const repositories: GithubRepository[] = [];
      let truncated = false;
      const installationIds: number[] = [];
      for (let page = 1; ; page++) {
        const { data } = await asUser("GET /user/installations", { per_page: PER_PAGE, page });
        for (const inst of data.installations) installationIds.push(Number(inst.id));
        if (data.installations.length < PER_PAGE) break;
      }
      outer: for (const installationId of installationIds) {
        for (let page = 1; ; page++) {
          const { data } = await asUser("GET /user/installations/{installation_id}/repositories", {
            installation_id: installationId,
            per_page: PER_PAGE,
            page,
          });
          for (const r of data.repositories) {
            if (repositories.length >= MAX_REPOSITORIES) {
              truncated = true;
              break outer;
            }
            repositories.push({
              id: Number(r.id),
              installationId,
              fullName: r.full_name,
              private: r.private,
              defaultBranch: r.default_branch ?? "main",
            });
          }
          if (data.repositories.length < PER_PAGE) break;
        }
      }
      return { user: { id: Number(user.id), login: user.login }, repositories, truncated };
    },

    async zipball(repo, ref, limit) {
      // One time limit for the whole download: the API's redirect, then the archive's body.
      const signal = AbortSignal.timeout(config.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS);
      return guarded(`downloading ${repo.fullName}@${ref.slice(0, 12)}`, async () => {
        const req = await asInstallation(repo);
        // GitHub answers with a redirect to a short-lived, signed download URL on another host (codeload.github.com).
        // It is followed here, not by fetch, so the installation token is never sent anywhere but the API.
        const res = await req("GET /repos/{owner}/{repo}/zipball/{ref}", {
          ...split(repo.fullName),
          ref,
          request: { parseSuccessResponseBody: false, redirect: "manual", signal },
        });
        let body = res.data as unknown as ReadableStream<Uint8Array> | null;
        let declared = Number(res.headers["content-length"] ?? NaN);
        if (res.status >= 300 && res.status < 400) {
          await body?.cancel().catch(() => {});
          const location = new URL(String(res.headers.location ?? ""), apiBaseUrl);
          if (location.protocol !== "https:") {
            throw new DomainError(
              "github_request_failed",
              502,
              `GitHub sent an unexpected archive location (${location.protocol}//…) for ${repo.fullName}.`,
            );
          }
          const download = await (config.fetch ?? fetch)(location, { redirect: "follow", signal });
          if (!download.ok) {
            await download.body?.cancel().catch(() => {});
            throw Object.assign(new Error(`archive download answered ${download.status}`), { status: download.status });
          }
          body = download.body;
          declared = Number(download.headers.get("content-length") ?? NaN);
        }
        return readCapped(body, declared, limit);
      });
    },

    async repository(repo) {
      return guarded(`looking up repository ${repo.repoId}`, async () => {
        const req = await asInstallation({ ...repo, fullName: "" });
        try {
          const { data } = await req("GET /repositories/{repository_id}", {
            repository_id: repo.repoId,
            request: { signal: AbortSignal.timeout(apiTimeoutMs) },
          });
          const d = data as { id: number; full_name: string; private: boolean; default_branch?: string };
          return { id: Number(d.id), fullName: d.full_name, private: Boolean(d.private), defaultBranch: d.default_branch ?? "main" };
        } catch (err) {
          if (status(err) === 404) return null;
          throw err;
        }
      });
    },

    async branchHead(repo, branch) {
      return guarded(`reading ${repo.fullName}'s branch ${branch}`, async () => {
        const req = await asInstallation(repo);
        try {
          const { data } = await req("GET /repos/{owner}/{repo}/git/ref/{ref}", {
            ...split(repo.fullName),
            ref: `heads/${branch}`,
            request: { signal: AbortSignal.timeout(apiTimeoutMs) },
          });
          return data.object.sha;
        } catch (err) {
          if (status(err) === 404) return null;
          throw err;
        }
      });
    },

    async pullRequest(repo, number) {
      return guarded(`reading ${repo.fullName}'s pull request #${number}`, async () => {
        const req = await asInstallation(repo);
        try {
          const { data } = await req("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
            ...split(repo.fullName),
            pull_number: number,
            request: { signal: AbortSignal.timeout(apiTimeoutMs) },
          });
          return { headSha: String(data.head?.sha ?? ""), open: data.state === "open" };
        } catch (err) {
          if (status(err) === 404) return null;
          throw err;
        }
      });
    },

    async userPermission(repo, login) {
      return guarded(`checking @${login}'s permission on ${repo.fullName}`, async () => {
        const req = await asInstallation(repo);
        try {
          const { data } = await req("GET /repos/{owner}/{repo}/collaborators/{username}/permission", {
            ...split(repo.fullName),
            username: login,
            request: { signal: AbortSignal.timeout(apiTimeoutMs) },
          });
          return { permission: data.permission, userId: Number(data.user?.id ?? 0) };
        } catch (err) {
          // GitHub doesn't know the user (renamed or deleted) or they have no relation to the repository.
          if (status(err) === 404) return { permission: "none", userId: 0 };
          throw err;
        }
      });
    },

    async upsertComment(repo, number, marker, body, commentId) {
      const req = await asInstallation(repo);
      const where = split(repo.fullName);
      const update = async (id: number) => {
        try {
          await req("PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}", {
            ...where,
            comment_id: id,
            body,
            request: { signal: AbortSignal.timeout(apiTimeoutMs) },
          });
          return true;
        } catch (err) {
          if (status(err) === 404) return false;
          throw err;
        }
      };
      if (commentId > 0 && (await update(commentId))) return commentId;
      if (commentId <= 0) {
        // Not recorded yet (an earlier attempt failed after creating it, say): the App's own comment with the marker.
        // Only the App's comments count, so a person quoting the marker can't redirect the updates.
        for (let page = 1; page <= 10; page++) {
          const { data } = await req("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
            ...where,
            issue_number: number,
            per_page: PER_PAGE,
            page,
            request: { signal: AbortSignal.timeout(apiTimeoutMs) },
          });
          const own = data.find((c) => c.user?.login === botLogin && (c.body ?? "").startsWith(marker));
          if (own && (await update(Number(own.id)))) return Number(own.id);
          if (data.length < PER_PAGE) break;
        }
      }
      const { data } = await req("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        ...where,
        issue_number: number,
        body,
        request: { signal: AbortSignal.timeout(apiTimeoutMs) },
      });
      return Number(data.id);
    },
  };
}

/** Reads an archive's body, refusing it (and stopping the download) once it is larger than `limit`. */
async function readCapped(body: ReadableStream<Uint8Array> | null, declared: number, limit: number): Promise<Uint8Array> {
  const tooLarge = () =>
    new DomainError("payload_too_large", 413, `The repository's archive exceeds the ${formatBytes(limit)} limit`);
  if (Number.isFinite(declared) && declared > limit) {
    await body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
