import { randomBytes } from "node:crypto";
import type { AclGrant, AppRole, AppState, EasierManifest, Visibility } from "@easier/schema";
import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { DomainError } from "../errors.ts";
import { appendResyncMarker } from "../sse.ts";
import type { AbuseStore } from "./abuse.ts";
import type { AuditLog } from "./audit.ts";
import { compareAppIds, lockAppRow } from "./deploy-fence.ts";
import { withActivityLocks } from "./iap-activity.ts";
import type { Quotas } from "./quotas.ts";
import {
  isReservedSlug,
  makeId,
  mapAppRow,
  MAX_SLUG_LENGTH,
  parseJsonOr,
  releasedSlug,
  slugify,
  type AppRecord,
  type UserRecord,
} from "./records.ts";

/** The app a PR preview belongs to: the preview follows its sharing. */
export interface PreviewOf {
  readonly id: string;
  readonly slug: string;
}

export type AppWithRole = AppRecord & {
  readonly role: AppRole;
  readonly grants: readonly AclGrant[];
  /** Whether the app is a PR preview following a live parent (its sharing can't be changed on its own). */
  readonly is_preview: boolean;
  /** The app this PR preview follows, when the user can see it (`previewOfFor`); else null. */
  readonly preview_of: PreviewOf | null;
  /**
   * When the app's newest release that went live was created (`listForUser`; null before its first one). A rollback
   * doesn't change it: it says when the app was last deployed, not which release it serves.
   */
  readonly last_deployed_at?: string | null;
};

export type AppGrantRow = AclGrant & { readonly app_id: string };

/**
 * The next hostname claim (`apps.host_claim`, #67), as an SQL expression: above every claim so far, of any app. Written
 * whenever an app takes its hostname (a create, a rename, a restore, an app-domain move, a deleted app's name released),
 * in the statement that writes the hostname. Later claims of a name always get higher numbers, which lets an IAP tell
 * which of two apps took a name last whatever order their events arrive in:
 * - A create, a rename, a released name and an app-domain move write the hostname under the environment's app-domain
 *   lock (`lockAppDomain`), which every write of a hostname holds until commit. So the claiming statement starts after
 *   every earlier claim and move of that name committed, and its maximum (read at statement start on Postgres's READ
 *   COMMITTED; SQLite serializes writes) includes the previous holder's claim. A unique-index wait alone wouldn't do:
 *   it doesn't refresh the statement's snapshot. (A create or a rename that finds the name still held, its holder's
 *   move away not committed yet, is refused, never left to wait for it.)
 * - A restore takes no such lock, but it reclaims the app's own hostname, which its row kept while deleted (nobody else
 *   could claim it meanwhile), so the maximum includes the app's own earlier claim.
 * Rows are never removed (deleted apps stay), so the maximum never goes back. Concurrent claims of different names may
 * get the same number; only claims of one name are compared.
 */
export const NEXT_HOST_CLAIM = "(SELECT COALESCE(MAX(host_claim), 0) + 1 FROM apps)";

const DNS_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** A lowercase DNS name: labels of 1-63 letters, digits and inner hyphens, 253 characters at most. */
export function isValidHostname(name: string): boolean {
  return name.length <= 253 && DNS_NAME.test(name);
}

/** The longest app domain: the longest slug, a dot and the domain still make a valid hostname. */
export const MAX_APP_DOMAIN_LENGTH = 253 - MAX_SLUG_LENGTH - 1;

/** An app domain (`easierapps.online`, `apps.acme.com`, `localhost`): no scheme, port, wildcard or edge dot. */
export function isValidAppDomain(domain: string): boolean {
  return domain.length <= MAX_APP_DOMAIN_LENGTH && isValidHostname(domain);
}

/** An app's hostname: its slug under its environment's app domain. Stored per app (the IAP routes by it). */
export function appHostname(slug: string, appDomain: string): string {
  const hostname = `${slug}.${appDomain}`;
  if (!isValidHostname(hostname)) throw new DomainError("invalid_hostname", 400, `'${hostname}' is not a valid hostname`);
  return hostname;
}

/** A new app (or a rename) asked for a name set aside for Easier's own pages (`RESERVED_SLUGS`). */
export const reservedNameError = (slug: string): DomainError =>
  new DomainError(
    "name_reserved",
    400,
    `The name '${slug}' is reserved. Pick another name: \`easier deploy --name <name>\`, \`name = "<name>"\` in easier.toml, ` +
      `or the name field of the request.`,
  );

/** What a deleted app's hold on its name says to its owner (`Apps.nameHold`): the 409 of a create or rename. */
export function heldNameMessage(slug: string, hold: "review" | "preview" | null): string {
  return hold === "review"
    ? `The name ${slug} belongs to an app you deleted that Easier is still reviewing, so it can't be used again until that review is done. Pick another name.`
    : `The name ${slug} belongs to a deleted pull request preview, which comes back if its pull request is reopened. Pick another name.`;
}

/** What a live app's owner is told when a rename is refused because the app is held for review (`Apps.rename`). */
export const HELD_RENAME_MESSAGE =
  "This app is under review, so it can't be renamed until the review is done. Its current name stays with it until then.";

/** A slug that can be a hostname's first label: 1-63 lowercase letters, digits and inner hyphens. */
export function isValidSlugLabel(slug: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug);
}

export type RehostedApp = {
  readonly id: string;
  readonly slug: string;
  readonly from: string;
  readonly to: string;
  /** With `renameInvalid`: the slug that replaces a legacy one that isn't a valid DNS label. */
  readonly newSlug?: string;
};

/** An app the move can't take as it is: refused (named in the dry run) until the operator resolves it. */
export type AppDomainProblem = { readonly id: string; readonly slug: string; readonly problem: string };

export interface AppDomainMove {
  readonly envId: string;
  readonly from: string;
  readonly to: string;
  /** The apps whose hostname changes (deleted ones included: hostnames stay unique). */
  readonly apps: readonly RehostedApp[];
  readonly problems: readonly AppDomainProblem[];
  readonly applied: boolean;
}

/** Whether the database has `table` (a read-only connection may face one that predates a migration). */
export async function hasTable(q: DbQueries, kind: "sqlite" | "postgres", table: string): Promise<boolean> {
  const row =
    kind === "sqlite"
      ? await q.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", table)
      : await q.get(
          "SELECT 1 AS x FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?",
          table,
        );
  return row !== null;
}

/** The domain most of the apps' hostnames use (`<slug>.<domain>`), if any. */
export async function appDomainOfApps(q: DbQueries, envIds: readonly string[]): Promise<string | undefined> {
  const rows = await q.all<{ slug: string; hostname: string }>(
    `SELECT slug, hostname FROM apps WHERE env_id IN (${envIds.map(() => "?").join(", ")})`,
    ...envIds,
  );
  const counts = new Map<string, number>();
  for (const r of rows) {
    if (r.hostname.startsWith(`${r.slug}.`)) {
      const domain = r.hostname.slice(r.slug.length + 1);
      counts.set(domain, (counts.get(domain) ?? 0) + 1);
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
}

/**
 * What moving `envIds`' apps (one environment; plus `local` for a default environment whose database still has to
 * adopt them) to `to` changes. Slugs stay as they are: an existing slug that isn't a valid DNS label (made by an
 * older release, e.g. ending with a hyphen) or too long under `to` is a problem, or, with `renameInvalid`, gets a
 * deterministic new slug: the slug cleaned up, else with the app's short id, else that with `-2` … `-9`, the first
 * whose slug and hostname no other app has or is planned to get (none free: a problem). A hostname another app holds
 * is a problem. Reads only.
 */
export async function planAppDomainMove(
  q: DbQueries,
  input: {
    readonly envId: string;
    readonly envIds: readonly string[];
    readonly from: string;
    readonly to: string;
    readonly renameInvalid: boolean;
  },
): Promise<AppDomainMove> {
  const { envId, envIds, from, to, renameInvalid } = input;
  const rows = await q.all<{ id: string; short_id: string; slug: string; hostname: string }>(
    `SELECT id, short_id, slug, hostname FROM apps WHERE env_id IN (${envIds.map(() => "?").join(", ")})
     ORDER BY created_at ASC, id ASC`,
    ...envIds,
  );
  const apps: RehostedApp[] = [];
  const problems: AppDomainProblem[] = [];
  // Slugs and hostnames this plan gives apps so far: no two apps may get the same one.
  const chosen = new Set<string>();
  const plannedHosts = new Set<string>();
  const slugFree = async (slug: string, id: string) =>
    !chosen.has(slug) &&
    !plannedHosts.has(`${slug}.${to}`) &&
    isValidSlugLabel(slug) &&
    isValidHostname(`${slug}.${to}`) &&
    (await q.get("SELECT 1 AS x FROM apps WHERE (slug = ? OR hostname = ?) AND id != ?", slug, `${slug}.${to}`, id)) ===
      null;
  for (const row of rows) {
    let slug = row.slug;
    let newSlug: string | undefined;
    if (!isValidSlugLabel(slug) || !isValidHostname(`${slug}.${to}`)) {
      const why = isValidSlugLabel(slug) ? `'${slug}.${to}' is too long` : `'${slug}' isn't a valid DNS label`;
      if (!renameInvalid) {
        problems.push({ id: row.id, slug, problem: `${why}; --rename-invalid renames it` });
        continue;
      }
      const base = slug
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+/, "")
        .slice(0, MAX_SLUG_LENGTH)
        .replace(/-+$/, "");
      const withId = (suffix: string) => {
        const prefix = base.slice(0, MAX_SLUG_LENGTH - suffix.length - 1).replace(/-+$/, "");
        return prefix ? `${prefix}-${suffix}` : `app-${suffix}`;
      };
      const candidates = [base, withId(row.short_id), ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => withId(`${row.short_id}-${n}`))];
      newSlug = undefined;
      for (const candidate of candidates) {
        if (candidate && (await slugFree(candidate, row.id))) {
          newSlug = candidate;
          break;
        }
      }
      if (!newSlug) {
        problems.push({
          id: row.id,
          slug,
          problem: `${why}, and no new slug is free (tried ${candidates.filter(Boolean).join(", ")}); rename it first`,
        });
        continue;
      }
      slug = newSlug;
    }
    const target = `${slug}.${to}`;
    if (chosen.has(slug) || plannedHosts.has(target)) {
      problems.push({ id: row.id, slug: row.slug, problem: `${target} is planned for another app of this move` });
      continue;
    }
    chosen.add(slug);
    plannedHosts.add(target);
    if (row.hostname === target) continue;
    const taken = await q.get<{ id: string; env_id: string }>(
      "SELECT id, env_id FROM apps WHERE hostname = ? AND id != ?",
      target,
      row.id,
    );
    if (taken) {
      problems.push({
        id: row.id,
        slug: row.slug,
        problem: `${target} already belongs to app ${taken.id} (environment ${taken.env_id})`,
      });
      continue;
    }
    apps.push({ id: row.id, slug: row.slug, from: row.hostname, to: target, ...(newSlug ? { newSlug } : {}) });
  }
  return { envId, from, to, apps, problems, applied: false };
}

/** Creation order with a deterministic tiebreak (copied preview ACLs share one timestamp). */
export const GRANT_ORDER = "created_at ASC, principal_type ASC, principal_id ASC";

/** Groups grant rows by app, preserving row order within each app. */
export function groupGrantsByApp(rows: readonly AppGrantRow[]): Map<string, AclGrant[]> {
  const byApp = new Map<string, AclGrant[]>();
  for (const { app_id, ...grant } of rows) {
    const list = byApp.get(app_id);
    if (list) list.push(grant);
    else byApp.set(app_id, [grant]);
  }
  return byApp;
}

/** Why a user can open an app: it is theirs, it was shared with them (a grant), or it is open to their org or to all. */
export type AppAccessVia = "owner" | "grant" | "org" | "public";

/** A user's role on an app and how they came by it. */
export interface AppAccess {
  readonly role: AppRole;
  readonly via: AppAccessVia;
}

function accessFromGrants(app: AppRecord, user: UserRecord, grants: readonly AclGrant[]): AppAccess | null {
  if (app.owner_user_id === user.id) return { role: "owner", via: "owner" };
  for (const g of grants) {
    if (g.principal_type === "user" && g.principal_id === user.id) return { role: g.role, via: "grant" };
    if (g.principal_type === "invite_email" && g.principal_id.toLowerCase() === user.email.toLowerCase()) {
      return { role: g.role, via: "grant" };
    }
  }
  if (app.visibility === "org" && app.org_domain === user.org_domain) return { role: "user", via: "org" };
  if (app.visibility === "public") return { role: "user", via: "public" };
  return null;
}

function roleFromGrants(app: AppRecord, user: UserRecord, grants: readonly AclGrant[]): AppRole | null {
  return accessFromGrants(app, user, grants)?.role ?? null;
}

export class Apps {
  constructor(
    private readonly db: DbAdapter,
    private readonly audit: AuditLog,
    private readonly options: {
      /** The default environment's app domain until one is stored (it is stored at the first app created). */
      readonly fallbackAppDomain: string;
      readonly defaultEnvId: string;
    },
    private readonly quotas?: Quotas,
    private readonly abuse?: AbuseStore,
  ) {}

  /** The environment's app domain: stored, else a BYOC environment's own, else the fallback. */
  async appDomainFor(envId: string, q: DbQueries = this.db): Promise<string> {
    const row = await q.get<{ app_domain: string }>("SELECT app_domain FROM app_domains WHERE env_id = ?", envId);
    if (row) return row.app_domain;
    const env = await q.get<{ app_domain: string }>("SELECT app_domain FROM environments WHERE id = ?", envId);
    return env?.app_domain ?? this.options.fallbackAppDomain;
  }

  /**
   * Inside a transaction: the environment's app domain, its row locked (created if missing) until commit. Every
   * hostname write takes it, so a domain move waits for writes in flight and later writes see the new domain.
   */
  private async lockAppDomain(tx: DbQueries, envId: string): Promise<string> {
    const row = await tx.get<{ app_domain: string }>(
      `INSERT INTO app_domains (env_id, app_domain, updated_at, updated_by)
       VALUES (?, COALESCE((SELECT app_domain FROM environments WHERE id = ?), ?), ?, 'default')
       ON CONFLICT (env_id) DO UPDATE SET app_domain = app_domains.app_domain
       RETURNING app_domain`,
      envId,
      envId,
      this.options.fallbackAppDomain,
      new Date().toISOString(),
    );
    return row!.app_domain;
  }

  /**
   * `lockAppDomain` for several environments (once each), in environment id order, so two transactions that lock the
   * same domains never wait on each other in a cycle.
   */
  private async lockAppDomains(tx: DbQueries, envIds: readonly string[]): Promise<Map<string, string>> {
    const domains = new Map<string, string>();
    for (const envId of [...new Set(envIds)].sort()) domains.set(envId, await this.lockAppDomain(tx, envId));
    return domains;
  }

  /**
   * Stores the environment's app domain if it has none: the domain its apps' hostnames already use (most of them),
   * else `configured` (`EASIER_APP_DOMAIN`). Never changes a stored one. Returns the stored domain, if any.
   */
  async seedAppDomain(envId: string, configured: string | undefined): Promise<string | null> {
    const stored = await this.db.get<{ app_domain: string }>("SELECT app_domain FROM app_domains WHERE env_id = ?", envId);
    if (stored) return stored.app_domain;
    const derived = await appDomainOfApps(this.db, [envId]);
    const value = derived ?? configured;
    if (!value) return null;
    await this.db.run(
      `INSERT INTO app_domains (env_id, app_domain, updated_at, updated_by) VALUES (?, ?, ?, ?)
       ON CONFLICT (env_id) DO NOTHING`,
      envId,
      value,
      new Date().toISOString(),
      derived ? "seed:existing-apps" : "seed:EASIER_APP_DOMAIN",
    );
    return this.appDomainFor(envId);
  }

  /**
   * Moves the environment to another app domain (scripts/ops/app-domain.ts): with `apply`, stores it and rewrites
   * every app's hostname to `<slug>.<to>` in one transaction, audited per app and for the environment, with a resync
   * marker so the environment's IAPs reload their routes. Refused, changing nothing, while the plan has problems
   * (`planAppDomainMove`). Without `apply`, only reports the plan. Idempotent: apps already on `to` are left alone.
   */
  async moveAppDomain(
    envId: string,
    to: string,
    operator: string,
    options: { readonly apply: boolean; readonly renameInvalid?: boolean },
  ): Promise<AppDomainMove> {
    if (!isValidAppDomain(to)) {
      throw new DomainError(
        "invalid_app_domain",
        400,
        `'${to}' is not a valid app domain (a lowercase DNS name of at most ${MAX_APP_DOMAIN_LENGTH} characters)`,
      );
    }
    const input = { envId, envIds: [envId], to, renameInvalid: options.renameInvalid ?? false };
    if (!options.apply) return planAppDomainMove(this.db, { ...input, from: await this.appDomainFor(envId) });

    // The environment's activity lock first (prepared outside the transaction), then the app domain's row, then the
    // apps' rows in id order (the lock order in store/deploy-fence.ts): an operator's quarantine of an app with its
    // previews, an account's suspension and an activity report write several of this environment's apps' rows too.
    return withActivityLocks(this.db, async () => [envId], async (tx) => {
      const from = await this.lockAppDomain(tx, envId);
      const move = await planAppDomainMove(tx, { ...input, from });
      if (move.problems.length > 0) {
        throw new DomainError(
          "app_domain_move_refused",
          409,
          `nothing moved: ${move.problems.length} app(s) need attention first:\n` +
            move.problems.map((p) => `  ${p.id} (slug '${p.slug}'): ${p.problem}`).join("\n"),
        );
      }
      const now = new Date().toISOString();
      await tx.run(
        "UPDATE app_domains SET app_domain = ?, updated_at = ?, updated_by = ? WHERE env_id = ?",
        to,
        now,
        operator,
        envId,
      );
      await tx.run("UPDATE environments SET app_domain = ? WHERE id = ?", to, envId);
      for (const app of [...move.apps].sort((a, b) => compareAppIds(a.id, b.id))) {
        await tx.run(
          `UPDATE apps SET slug = ?, hostname = ?, route_version = route_version + 1, host_claim = ${NEXT_HOST_CLAIM}
           WHERE id = ?`,
          app.newSlug ?? app.slug,
          app.to,
          app.id,
        );
        if (app.newSlug) {
          await this.audit.record(
            app.id,
            operator,
            "admin",
            "app.renamed",
            `Renamed app ${app.slug} to ${app.newSlug}: '${app.slug}' isn't a valid DNS label (app domain move)`,
            { from: app.slug, to: app.newSlug },
            tx,
          );
        }
        await this.audit.record(
          app.id,
          operator,
          "admin",
          "app.rehosted",
          `Moved app ${app.newSlug ?? app.slug} to ${app.to} (was ${app.from})`,
          { from: app.from, to: app.to },
          tx,
        );
      }
      await this.audit.record(
        `env:${envId}`,
        operator,
        "admin",
        "env.app_domain.moved",
        `App domain ${from} -> ${to} (${move.apps.length} app(s) moved)`,
        { from, to, apps: move.apps.length },
        tx,
      );
      await appendResyncMarker(tx, envId, `the app domain moved to ${to}`);
      return { ...move, applied: true };
    });
  }

  /** Through `q` when it must commit with other changes (e.g. a PR preview's association). */
  async createOrGet(
    owner: UserRecord,
    slugInput: string,
    q: DbQueries = this.db,
    /**
     * `preview`: a PR's preview app (counts against the owner's `previews`, not `active_apps`). `admit`: more checks
     * that must pass before the app is created, under the owner's account lock (a preview's deploy quotas).
     */
    options: {
      readonly preview?: boolean;
      readonly admit?: (tx: DbQueries) => Promise<void>;
      /** Who asks, for the audit of a name this create takes from a deleted app of the owner. */
      readonly actorType?: "human" | "agent" | "git";
    } = {},
  ): Promise<{ readonly app: AppRecord; readonly created: boolean }> {
    // In a transaction: the hostname is written under the app domain's lock (see lockAppDomain).
    if (q === this.db) return this.db.transaction((tx) => this.createOrGet(owner, slugInput, tx, options));
    const slug = slugify(slugInput);
    const existing = await this.getBySlug(slug, q);
    if (existing && !(await this.nameReleasable(existing, owner.id, q))) {
      return { app: existing, created: false };
    }
    // A new app (a deleted one's name is released to it) never takes a reserved name; apps that have one keep it.
    if (isReservedSlug(slug)) throw reservedNameError(slug);

    const id = makeId("app");
    const shortId = randomBytes(3).toString("hex");
    // The owner's account lock first, then the app domains' (the lock order in store/deploy-fence.ts): the owner's active
    // apps are counted under it, so concurrent creates can't both pass the limit.
    await this.quotas?.lock(q, owner.id);
    // The holder of the name, read again under the owner's lock and before the quota checks: another create may have
    // taken the name since the read above (then this one is answered with that app, whatever the quota says), and the
    // holder's hold (an operator's, a flag) can't change under it.
    const holder = existing ? await this.getBySlug(slug, q) : null;
    if (holder && !(await this.nameReleasable(holder, owner.id, q))) return { app: holder, created: false };
    const domains = await this.lockAppDomains(q, [this.options.defaultEnvId, ...(holder ? [holder.env_id] : [])]);
    const hostname = appHostname(slug, domains.get(this.options.defaultEnvId)!);
    await this.quotas?.assertCanAddApp(q, owner.id, { preview: options.preview });
    await options.admit?.(q);
    // Only now that the app is admitted does the deleted one give up its name.
    if (holder) await this.releaseName(holder, owner, options.actorType ?? "human", q, domains.get(holder.env_id)!);
    const now = new Date().toISOString();

    await q.run(
      `INSERT INTO apps (id, short_id, slug, hostname, owner_user_id, owner_email, runtime_tier, db_engine, spa_fallback, visibility, org_domain, state, active_release_id, acl_epoch, env_id, created_at, host_claim)
       VALUES (?, ?, ?, ?, ?, ?, 'static', 'none', 1, 'restricted', ?, 'active', '', 1, ?, ?, ${NEXT_HOST_CLAIM})`,
      id,
      shortId,
      slug,
      hostname,
      owner.id,
      owner.email,
      owner.org_domain,
      this.options.defaultEnvId,
      now,
    );

    await q.run(
      `INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at)
       VALUES (?, 'invite_email', ?, 'owner', ?, ?)`,
      id,
      owner.email,
      owner.id,
      now,
    );

    await this.audit.record(
      id,
      owner.email,
      "human",
      "app.created",
      `Created app ${slug} (visibility: restricted)`,
      {},
      q,
    );
    return { app: (await this.getById(id, q))!, created: true };
  }

  /**
   * Why a deleted app keeps its name from a new app of its owner (null: it gives it up):
   *
   * - `review`: an operator holds it (`operator_quarantined`: a reported app, a suspended account's), a content scan
   *   flagged it and nobody cleared the flag (`content_flagged_at`), or an abuse report against it is still open (an
   *   operator hasn't acted yet, and can't once the app is deleted: `operatorQuarantineApp` refuses deleted apps).
   *   Deleting the app must not hand its URL to a fresh, unheld app: the name stays with the deleted app until an
   *   operator releases it (resolves or dismisses the report, clears the flag).
   * - `preview`: a pull request's preview its PR's close (or a refused deploy's undo) deleted: a reopened PR restores
   *   it (`PrPreviews.claim`). A preview deleted by hand (`deleted_by_close = 0`) is never restored by a claim, so its
   *   name is free.
   */
  async nameHold(app: AppRecord, q: DbQueries = this.db): Promise<"review" | "preview" | null> {
    if (await this.underReview(app, q)) return "review";
    // Once its purge began a preview can't be restored (30 days after its PR closed): its name is free.
    if ((app.purge_started_at ?? 0) > 0) return null;
    const restorable = await q.get("SELECT 1 AS x FROM pr_previews WHERE preview_app_id = ? AND deleted_by_close = 1", app.id);
    return restorable === null ? null : "preview";
  }

  /**
   * Whether `app` (live or deleted) is held for review: an operator holds it, a content scan flagged it and nobody
   * cleared the flag, or an abuse report against it is still open. The `review` of `nameHold`, and what a rename of a
   * live app is refused for (`rename`): its name must stay on it until an operator releases it.
   */
  private async underReview(app: AppRecord, q: DbQueries): Promise<boolean> {
    if (app.operator_quarantined || (app.content_flagged_at ?? 0) > 0) return true;
    // Read through `q`: the caller's transaction, under the owner's account lock (as the rest of the hold is).
    const reported = await q.get("SELECT 1 AS x FROM abuse_reports WHERE app_id = ? AND status = 'open' LIMIT 1", app.id);
    return reported !== null;
  }

  /**
   * Whether `app`, which holds a name (slug and hostname) someone asks for, is a deleted app of `owner` that gives it
   * up. Nothing of an app is addressed by its slug or hostname (files, functions, tasks, routes, sign-in cookies and
   * links all go by its id or short id), so a deleted app's name can go to a new app, which has its own id. Not: another
   * owner's deleted app (its name stays held, as before), and one with a `nameHold`.
   */
  private async nameReleasable(app: AppRecord, ownerId: string, q: DbQueries): Promise<boolean> {
    if (app.state !== "deleted" || app.owner_user_id !== ownerId) return false;
    return (await this.nameHold(app, q)) === null;
  }

  /**
   * Moves a deleted app off its name inside the transaction, to a placeholder (`releasedSlug`, at most 41 characters,
   * a name `slugify` never makes), so the unique slug and hostname go to a new app. `appDomain` is the app domain of the
   * deleted app's environment, locked by the caller (`lockAppDomains`: its hostname is written under that lock). The
   * route version is left as it is: the IAPs' tombstone of the app is by id, and a late event of the deleted app (its
   * old hostname) is older than it.
   */
  private async releaseName(
    app: AppRecord,
    actor: UserRecord,
    actorType: "human" | "agent" | "git",
    q: DbQueries,
    appDomain: string,
  ): Promise<void> {
    const tombstone = releasedSlug(app);
    const hostname = appHostname(tombstone, appDomain);
    const { changes } = await q.run(
      `UPDATE apps SET slug = ?, hostname = ?, host_claim = ${NEXT_HOST_CLAIM}
       WHERE id = ? AND state = 'deleted' AND slug = ?`,
      tombstone,
      hostname,
      app.id,
      app.slug,
    );
    if (changes !== 1) throw new DomainError("app_state_changed", 409, "The name changed hands meanwhile; try again.");
    await this.audit.record(
      app.id,
      actor.email,
      actorType,
      "app.name.released",
      `The deleted app's name ${app.slug} (${app.hostname}) went to a new app`,
      { slug: app.slug, hostname: app.hostname },
      q,
    );
  }

  /**
   * In a transaction: takes the app's row lock (which every write of the app takes; held until commit) and reads the
   * app under it, so what's read is the latest committed state and no write of the app commits until this does.
   */
  async lockRow(q: DbQueries, appId: string): Promise<AppRecord | null> {
    await q.run("UPDATE apps SET route_version = route_version WHERE id = ?", appId);
    return this.getById(appId, q);
  }

  async getById(id: string, q: DbQueries = this.db): Promise<AppRecord | null> {
    const row = await q.get<Record<string, unknown>>("SELECT * FROM apps WHERE id = ?", id);
    return row ? mapAppRow(row) : null;
  }

  /** The exact slug first (older releases made slugs today's rules no longer produce), then its slugified form. */
  async getBySlug(slug: string, q: DbQueries = this.db): Promise<AppRecord | null> {
    const exact = slug.trim().toLowerCase();
    const slugified = slugify(slug);
    const row =
      (exact ? await q.get<Record<string, unknown>>("SELECT * FROM apps WHERE slug = ?", exact) : null) ??
      (slugified !== exact ? await q.get<Record<string, unknown>>("SELECT * FROM apps WHERE slug = ?", slugified) : null);
    return row ? mapAppRow(row) : null;
  }

  /** Resolves an app by id, falling back to slug. */
  async getByKey(key: string): Promise<AppRecord | null> {
    return (await this.getById(key)) ?? (await this.getBySlug(key));
  }

  async listForUser(user: UserRecord): Promise<AppWithRole[]> {
    // Mirrors roleFromGrants in SQL so only visible apps (and their grants) are loaded; roleFromGrants still decides.
    const visibleApps = `SELECT id FROM apps
       WHERE state != 'deleted' AND (
         owner_user_id = ?
         OR visibility = 'public'
         OR (visibility = 'org' AND org_domain = ?)
         OR id IN (
           SELECT app_id FROM app_acl_grants
           WHERE (principal_type = 'user' AND principal_id = ?)
              OR (principal_type = 'invite_email' AND lower(principal_id) = lower(?))
         )
       )`;
    const visibleParams = [user.id, user.org_domain, user.id, user.email];
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT apps.*,
         (SELECT r.created_at FROM releases r
          WHERE r.app_id = apps.id AND r.activated_at IS NOT NULL
          ORDER BY r.seq_num DESC LIMIT 1) AS last_deployed_at
       FROM apps WHERE id IN (${visibleApps}) ORDER BY created_at DESC`,
      ...visibleParams,
    );
    const apps = rows.map(mapAppRow);
    const lastDeployedAt = new Map(rows.map((r) => [String(r["id"]), r["last_deployed_at"] ? String(r["last_deployed_at"]) : null]));
    // A subquery instead of an IN (?, ?, …) list keeps the parameter count constant however many apps are visible.
    const grantRows = await this.db.all<AppGrantRow>(
      `SELECT app_id, principal_type, principal_id, role FROM app_acl_grants
       WHERE app_id IN (${visibleApps}) ORDER BY ${GRANT_ORDER}`,
      ...visibleParams,
    );
    const grantsByApp = groupGrantsByApp(grantRows);
    const previewRows = await this.db.all<{ preview_app_id: string; id: string; slug: string }>(
      `SELECT p.preview_app_id, parent.id, parent.slug FROM pr_previews p JOIN apps parent ON parent.id = p.parent_app_id
       WHERE parent.state != 'deleted' AND p.preview_app_id IN (${visibleApps})`,
      ...visibleParams,
    );
    const parentOf = new Map(previewRows.map((r) => [r.preview_app_id, { id: r.id, slug: r.slug }]));
    const result: Omit<AppWithRole, "preview_of" | "is_preview">[] = [];
    for (const app of apps) {
      const grants = grantsByApp.get(app.id) ?? [];
      const role = roleFromGrants(app, user, grants);
      if (role) result.push({ ...app, role, grants, last_deployed_at: lastDeployedAt.get(app.id) ?? null });
    }
    // A parent is named only to someone who can see it (it is in this list too).
    const listed = new Set(result.map((a) => a.id));
    return result.map((app) => {
      const parent = parentOf.get(app.id);
      return { ...app, is_preview: !!parent, preview_of: parent && listed.has(parent.id) ? parent : null };
    });
  }

  /**
   * Refuses a sharing change on a PR preview (`409 preview_follows_parent`): its sharing is its parent's, copied again
   * at every deploy, so a change made here would be lost then. The parent (`details.parent`, and in the message) is
   * named only to someone who can see it.
   */
  async assertNotPreview(app: AppRecord, actor: UserRecord, q: DbQueries = this.db): Promise<void> {
    const parent = await this.previewOf(app.id, q);
    if (!parent) return;
    throw this.previewFollowsParent(app, (await this.canSee(parent, actor, q)) ? parent : null);
  }

  previewFollowsParent(app: AppRecord, parent: PreviewOf | null, why?: string): DomainError {
    const follows = parent
      ? `'${app.slug}' is a preview of '${parent.slug}' and follows its sharing`
      : `'${app.slug}' is a pull request's preview and follows the sharing of the app it previews`;
    const instead = parent ? `Change the sharing of '${parent.slug}' instead.` : "Change that app's sharing instead.";
    return new DomainError(
      "preview_follows_parent",
      409,
      `${follows}, so changes here would be undone at its next deploy. ${why ? `${why} ` : ""}${instead}`,
      { parent },
    );
  }

  /**
   * The app `appId` is a PR preview of (`pr_previews`), or null; also null once that app is deleted: the preview no
   * longer follows anything (its sharing was narrowed with the delete) and is shared like any other app.
   */
  async previewOf(appId: string, q: DbQueries = this.db): Promise<PreviewOf | null> {
    return q.get<PreviewOf>(
      `SELECT parent.id, parent.slug FROM pr_previews p JOIN apps parent ON parent.id = p.parent_app_id
       WHERE p.preview_app_id = ? AND parent.state != 'deleted'`,
      appId,
    );
  }

  /** `previewOf`, for `viewer`: null unless they can see the parent (never identifies an app they can't open). */
  async previewOfFor(appId: string, viewer: UserRecord, q: DbQueries = this.db): Promise<PreviewOf | null> {
    return (await this.previewInfoFor(appId, viewer, q)).preview_of;
  }

  /** Whether `appId` is a preview (said to anyone), and its parent when `viewer` can see it. */
  async previewInfoFor(
    appId: string,
    viewer: UserRecord,
    q: DbQueries = this.db,
  ): Promise<{ readonly is_preview: boolean; readonly preview_of: PreviewOf | null }> {
    const parent = await this.previewOf(appId, q);
    if (!parent) return { is_preview: false, preview_of: null };
    return { is_preview: true, preview_of: (await this.canSee(parent, viewer, q)) ? parent : null };
  }

  private async canSee(ref: PreviewOf, user: UserRecord, q: DbQueries): Promise<boolean> {
    const app = await this.getById(ref.id, q);
    return !!app && app.state !== "deleted" && (await this.roleOf(app, user, q)) !== null;
  }

  async grants(appId: string, q: DbQueries = this.db): Promise<readonly AclGrant[]> {
    return q.all<AclGrant>(
      `SELECT principal_type, principal_id, role FROM app_acl_grants WHERE app_id = ? ORDER BY ${GRANT_ORDER}`,
      appId,
    );
  }

  async roleOf(app: AppRecord, user: UserRecord, q: DbQueries = this.db): Promise<AppRole | null> {
    if (app.owner_user_id === user.id) return "owner";
    return roleFromGrants(app, user, await this.grants(app.id, q));
  }

  /** `roleOf`, and how the user came by it (see `AppAccess`). */
  async accessOf(app: AppRecord, user: UserRecord, q: DbQueries = this.db): Promise<AppAccess | null> {
    if (app.owner_user_id === user.id) return { role: "owner", via: "owner" };
    return accessFromGrants(app, user, await this.grants(app.id, q));
  }

  async canEdit(app: AppRecord, user: UserRecord, q: DbQueries = this.db): Promise<boolean> {
    const role = await this.roleOf(app, user, q);
    return role === "owner" || role === "editor";
  }

  /**
   * Inside a transaction: takes the app owner's account lock (which every sharing change, delete and preview copy
   * takes) and checks, as the app is now, that it isn't deleted (404; unless `allowDeleted`) and that `actor` may
   * change its sharing (owner or editor; 403 otherwise). Both may have changed since the caller checked them. Returns
   * the app read under the lock.
   *
   * On Postgres it then locks the app's row and its live PR previews' in app-id order (`lockParentAndPreviews`)
   * before reading the app: every caller (`updateSharing`, an approval's decision) writes the parent and then its
   * previews, while an app-domain move writes an environment's apps in id order without the owner's row. Locking the
   * parent alone first (as a `SELECT ... FOR UPDATE` did) deadlocked with the move when a preview's id is below its
   * parent's. The row lock also keeps the guarantee that a release going live (which locks the app's row first, then
   * flags the app) commits before the read or waits for this change, so a widening never misses that flag. It is the
   * same lock the release takes (`lockAppRow`), not `FOR UPDATE`: a stronger lock on a row already held could wait
   * for an in-flight foreign-key share lock whose holder waits for this transaction.
   */
  async lockSharing(
    q: DbQueries,
    appId: string,
    actor: UserRecord,
    options: { readonly allowDeleted?: boolean } = {},
  ): Promise<AppRecord> {
    let app = await this.getById(appId, q);
    if (!app) throw new DomainError("app_not_found", 404);
    if (this.quotas) {
      await this.quotas.lock(q, app.owner_user_id);
      app = (await this.getById(appId, q))!;
    }
    if (this.db.kind === "postgres") {
      await this.lockParentAndPreviews(q, appId);
      app = (await this.getById(appId, q))!;
    }
    if (app.state === "deleted" && !options.allowDeleted) throw new DomainError("app_not_found", 404);
    if (!(await this.canEdit(app, actor, q))) throw new DomainError("forbidden", 403);
    return app;
  }

  async updateSharing(
    appId: string,
    actor: UserRecord,
    patch: {
      readonly visibility?: Visibility;
      readonly upsertGrant?: { readonly email: string; readonly role: "user" | "editor" };
      readonly removeEmail?: string;
    },
    actorType: "human" | "agent" = "human",
    /** Through `q` when it must commit with other changes (an approval's decision). */
    q?: DbQueries,
  ): Promise<AppRecord> {
    if (!q) return this.db.transaction((tx) => this.updateSharing(appId, actor, patch, actorType, tx));
    const grantsChange = patch.upsertGrant !== undefined || patch.removeEmail !== undefined;
    // Every sharing change runs under the owner's account lock, the app read again and the actor's permission checked
    // again (another request may have changed either since the caller checked): becoming public counts against their
    // public apps, and the app's PR previews (which mirror it) follow the change, never racing a preview copying the
    // parent's sharing (`copyAclToPreview`).
    const app = await this.lockSharing(q, appId, actor);
    await this.assertNotPreview(app, actor, q);
    if (actorType === "agent") {
      // Agents widen only through a human's approval: the caller decided none was needed from the app as it was then.
      const rank: Record<Visibility, number> = { restricted: 0, org: 1, public: 2 };
      if (patch.upsertGrant || (patch.visibility && rank[patch.visibility] > rank[app.visibility])) {
        throw new DomainError(
          "approval_required",
          409,
          `The sharing of '${app.slug}' changed meanwhile; this change now needs a human's approval. Try again.`,
        );
      }
    }
    if (patch.visibility && app.state !== "deleted" && this.abuse) {
      await this.abuse.assertCanWidenSharing(q, app, patch.visibility, { self: actor.id === app.owner_user_id });
    }
    if (patch.visibility === "public" && app.visibility !== "public" && app.state !== "deleted" && this.quotas) {
      await this.quotas.assertCanMakePublic(q, app, { self: actor.id === app.owner_user_id });
    }
    const updated = await this.applySharing(q, app, actor, patch, actorType);
    // The IAPs' ACL event commits with the change (never published after it: a crash in between, or a late copy
    // overtaking a newer revocation).
    await this.publishAclInTx?.(q, appId);
    if (patch.visibility || grantsChange) {
      await this.followParent(q, updated, { visibility: patch.visibility, grants: grantsChange }, actor.email, actorType);
    }
    return updated;
  }

  /**
   * Locks the app's row and its live PR previews' rows in app-id order (store/deploy-fence.ts), before a transaction
   * writes the parent and then its previews (`followParent`): it holds only the owner's row, while an app-domain move
   * writes the environment's apps in id order, so writing the parent first could meet it head-on. Run under the
   * owner's account lock, which keeps the set of previews from changing.
   */
  private async lockParentAndPreviews(q: DbQueries, parentId: string): Promise<void> {
    const previews = await q.all<{ id: string }>(
      `SELECT a.id FROM apps a JOIN pr_previews p ON p.preview_app_id = a.id
       WHERE p.parent_app_id = ? AND a.state != 'deleted'`,
      parentId,
    );
    for (const id of [parentId, ...previews.map((p) => String(p.id))].sort(compareAppIds)) await lockAppRow(q, id);
  }

  /**
   * The live PR previews of `parent` follow a change of its sharing (previews mirror their parent): those wider than
   * `visibility` are narrowed to it (a preview made public on its own goes private with its parent too), and with
   * `grants` their grants are synced to the parent's (`syncGrantsFromParent`: a person removed from the parent loses
   * its previews too). Audited on each preview changed, with its ACL event committed in `q`'s transaction. Run under
   * the owner's account lock.
   */
  private async followParent(
    q: DbQueries,
    parent: AppRecord,
    change: { readonly visibility?: Visibility; readonly grants?: boolean },
    actorEmail: string,
    actorType: string,
  ): Promise<void> {
    const rank: Record<Visibility, number> = { restricted: 0, org: 1, public: 2 };
    const previews = await q.all<{ id: string; slug: string; visibility: Visibility }>(
      `SELECT a.id, a.slug, a.visibility FROM apps a JOIN pr_previews p ON p.preview_app_id = a.id
       WHERE p.parent_app_id = ? AND a.state != 'deleted'`,
      parent.id,
    );
    for (const preview of previews) {
      const visibility =
        change.visibility && rank[preview.visibility] > rank[change.visibility] ? change.visibility : undefined;
      const synced = change.grants ? await this.syncGrantsFromParent(q, parent, preview.id) : null;
      const grantsChanged = synced !== null && (synced.removed.length > 0 || synced.upserted.length > 0);
      if (!visibility && !grantsChanged) continue;
      if (visibility) {
        await q.run("UPDATE apps SET visibility = ?, acl_epoch = acl_epoch + 1 WHERE id = ?", visibility, preview.id);
      } else {
        await q.run("UPDATE apps SET acl_epoch = acl_epoch + 1 WHERE id = ?", preview.id);
      }
      const what = !visibility
        ? "Grants synced"
        : `Narrowed to ${visibility}${grantsChanged ? " and grants synced" : ""}`;
      const message = `${what} with its parent app ${parent.slug}`;
      await this.audit.record(
        preview.id,
        actorEmail,
        actorType,
        "app.share.updated",
        message,
        { ...(visibility ? { visibility } : {}), ...(grantsChanged ? synced : {}), parent_app_id: parent.id },
        q,
      );
      await this.publishAclInTx?.(q, preview.id);
    }
  }

  /**
   * Syncs one live preview's grants with its parent's (the one-time reconcile of previews made before grants were
   * fully synced), under the owner's account lock: audited and its ACL event committed in `q`'s transaction only when
   * something changed. Visibility is left alone (narrowings already reached previews; widenings wait for a deploy).
   */
  async reconcilePreviewGrants(q: DbQueries, parentAppId: string, previewAppId: string): Promise<boolean> {
    let parent = await this.getById(parentAppId, q);
    if (!parent) return false;
    if (this.quotas) {
      await this.quotas.lock(q, parent.owner_user_id);
      parent = (await this.getById(parentAppId, q))!;
    }
    // A deleted parent's preview follows nothing (`previewOf`): its grants may have changed on their own since.
    if (parent.state === "deleted") return false;
    const preview = await this.getById(previewAppId, q);
    if (!preview || preview.state === "deleted") return false;
    const synced = await this.syncGrantsFromParent(q, parent, previewAppId);
    if (synced.removed.length === 0 && synced.upserted.length === 0) return false;
    await q.run("UPDATE apps SET acl_epoch = acl_epoch + 1 WHERE id = ?", previewAppId);
    await this.audit.record(
      previewAppId,
      "system",
      "admin",
      "app.share.updated",
      `Grants synced with its parent app ${parent.slug} (one-time reconcile)`,
      { ...synced, parent_app_id: parent.id },
      q,
    );
    await this.publishAclInTx?.(q, previewAppId);
    return true;
  }

  /**
   * Makes the preview's grants its parent's: grants the parent doesn't have are removed and the parent's are added or
   * get its role. The preview's owner grant is its own and stays; the parent's owner grant isn't copied. A grant added
   * on the preview directly lasts until the next sync. Returns what changed.
   */
  private async syncGrantsFromParent(
    q: DbQueries,
    parent: AppRecord,
    previewAppId: string,
  ): Promise<{ readonly removed: readonly string[]; readonly upserted: readonly { principal: string; role: AppRole }[] }> {
    const key = (g: AclGrant) => `${g.principal_type}:${g.principal_id}`;
    const parentGrants = (await this.grants(parent.id, q)).filter((g) => g.role !== "owner");
    const previewGrants = new Map((await this.grants(previewAppId, q)).map((g) => [key(g), g]));
    const wanted = new Set(parentGrants.map(key));
    const removed: string[] = [];
    const upserted: { principal: string; role: AppRole }[] = [];
    for (const [k, g] of previewGrants) {
      if (g.role === "owner" || wanted.has(k)) continue;
      await q.run(
        "DELETE FROM app_acl_grants WHERE app_id = ? AND principal_type = ? AND principal_id = ?",
        previewAppId,
        g.principal_type,
        g.principal_id,
      );
      removed.push(g.principal_id);
    }
    const now = new Date().toISOString();
    for (const g of parentGrants) {
      const current = previewGrants.get(key(g));
      if (current && (current.role === g.role || current.role === "owner")) continue;
      await q.run(
        `INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (app_id, principal_type, principal_id) DO UPDATE SET role = excluded.role`,
        previewAppId,
        g.principal_type,
        g.principal_id,
        g.role,
        parent.owner_user_id,
        now,
      );
      upserted.push({ principal: g.principal_id, role: g.role });
    }
    return { removed, upserted };
  }

  /**
   * Appends an app's ACL event to the IAPs' outbox in a transaction (set by the store: the data plane's records live
   * there), read in that transaction, so the event carries the `acl_epoch` its change committed. Every sharing change
   * publishes through it: the app's own, and its previews following it.
   */
  publishAclInTx?: (q: DbQueries, appId: string) => Promise<void>;

  /**
   * Appends an app's ACL (unless `acl` is false: already published in this transaction), then its route, to the IAPs'
   * outbox in a transaction that wrote the app's row (set by the store). Used when a PR preview's claim creates or
   * restores it: it is live (in snapshots) from that commit on, so streams get it with that commit too.
   */
  publishAppInTx?: (q: DbQueries, appId: string, options: { readonly acl: boolean }) => Promise<void>;

  private async applySharing(
    q: DbQueries,
    app: AppRecord,
    actor: UserRecord,
    patch: {
      readonly visibility?: Visibility;
      readonly upsertGrant?: { readonly email: string; readonly role: "user" | "editor" };
      readonly removeEmail?: string;
    },
    actorType: "human" | "agent",
  ): Promise<AppRecord> {
    const appId = app.id;
    if (patch.visibility) {
      await q.run("UPDATE apps SET visibility = ? WHERE id = ?", patch.visibility, appId);
    }

    if (patch.upsertGrant) {
      const email = patch.upsertGrant.email.trim().toLowerCase();
      if (email && email !== app.owner_email) {
        await q.run(
          `INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at)
           VALUES (?, 'invite_email', ?, ?, ?, ?)
           ON CONFLICT (app_id, principal_type, principal_id) DO UPDATE SET role = excluded.role`,
          appId,
          email,
          patch.upsertGrant.role,
          actor.id,
          new Date().toISOString(),
        );
      }
    }

    if (patch.removeEmail) {
      const email = patch.removeEmail.trim().toLowerCase();
      if (email !== app.owner_email) {
        await q.run(
          "DELETE FROM app_acl_grants WHERE app_id = ? AND principal_type = 'invite_email' AND principal_id = ?",
          appId,
          email,
        );
      }
    }

    await q.run("UPDATE apps SET acl_epoch = acl_epoch + 1 WHERE id = ?", appId);
    await this.audit.record(
      appId,
      actor.email,
      actorType,
      "app.share.updated",
      "Updated sharing settings",
      { visibility: patch.visibility, grant: patch.upsertGrant, removed: patch.removeEmail },
      q,
    );
    return (await this.getById(appId, q))!;
  }

  /** Through `q` when it must commit with other changes (e.g. a container app's stop). */
  async setState(
    appId: string,
    state: AppState,
    actorEmail = "system",
    actorType = "admin",
    q: DbQueries = this.db,
    /**
     * Only from these states (checked by the update itself, so a change committed meanwhile, e.g. a delete, wins):
     * otherwise refused (404 when the app is deleted, else 409).
     */
    from?: readonly AppState[],
  ): Promise<AppRecord> {
    // Leaving `deleted` (a reopened PR's preview) is a new route version, like deleting, and claims the hostname again.
    const { changes } = await q.run(
      `UPDATE apps SET state = ?, acl_epoch = acl_epoch + 1,
         route_version = route_version + CASE WHEN state = 'deleted' AND CAST(? AS TEXT) != 'deleted' THEN 1 ELSE 0 END,
         host_claim = CASE WHEN state = 'deleted' AND CAST(? AS TEXT) != 'deleted' THEN ${NEXT_HOST_CLAIM} ELSE host_claim END
       WHERE id = ?
         -- A deleted app whose purge began (app-purge.ts) is gone for good: its runtime data is being or was removed.
         AND (state != 'deleted' OR purge_started_at = 0 OR CAST(? AS TEXT) = 'deleted')${
           from ? ` AND state IN (${from.map(() => "?").join(", ")})` : ""
         }`,
      state,
      state,
      state,
      appId,
      state,
      ...(from ?? []),
    );
    if (changes !== 1) {
      const current = await this.getById(appId, q);
      if (!current || current.state === "deleted") throw new DomainError("app_not_found", 404);
      throw new DomainError("app_state_changed", 409, `The app is ${current.state} now; reload and try again.`);
    }
    await this.audit.record(
      appId,
      actorEmail,
      actorType,
      "app.state.changed",
      `App state changed to ${state}`,
      { state },
      q,
    );
    return (await this.getById(appId, q))!;
  }

  /** `actorType` "git": a closed pull request deleted its preview on the owner's behalf. */
  async delete(
    appId: string,
    actor: UserRecord,
    q: DbQueries = this.db,
    actorType: "human" | "agent" | "git" = "human",
  ): Promise<AppRecord | null> {
    let app = await this.getById(appId, q);
    if (!app) return null;
    // Under the owner's account lock: a deleted parent's PR previews are narrowed to private with it (a public preview
    // of a deleted parent would count as a public app).
    if (this.quotas) {
      await this.quotas.lock(q, app.owner_user_id);
      app = (await this.getById(appId, q))!;
    }
    await this.lockParentAndPreviews(q, appId);
    // A new route version: IAPs keep it as the deleted route's tombstone and drop older upserts of the app.
    await q.run(
      `UPDATE apps SET state = 'deleted', acl_epoch = acl_epoch + 1,
         route_version = route_version + CASE WHEN state = 'deleted' THEN 0 ELSE 1 END,
         deleted_at = CASE WHEN state = 'deleted' THEN deleted_at ELSE ? END
       WHERE id = ?`,
      Date.now(),
      appId,
    );
    await this.audit.record(appId, actor.email, actorType, "app.deleted", `Deleted app ${app.slug}`, {}, q);
    await this.followParent(q, app, { visibility: "restricted" }, actor.email, actorType);
    return this.getById(appId, q);
  }

  /** The new hostname is under the app's own environment's app domain. Through `q` when it must commit with others. */
  async rename(appId: string, newSlugRaw: string, actor: UserRecord, q?: DbQueries): Promise<AppRecord> {
    if (!q) return this.db.transaction((tx) => this.rename(appId, newSlugRaw, actor, tx));
    const newSlug = slugify(newSlugRaw);
    const app = await this.getById(appId, q);
    if (!app) throw new DomainError("app_not_found", 404);
    if (isReservedSlug(newSlug) && newSlug !== app.slug) throw reservedNameError(newSlug);
    // The owner's account lock first, then the app domains' (the lock order in store/deploy-fence.ts, as a PR preview's
    // claim takes them). The holder of the name is read under it: a deleted app of the owner gives its name up (see
    // createOrGet), unless it has a hold.
    await this.quotas?.lock(q, app.owner_user_id);
    // An app held for review keeps its name: a rename would free the held URL for a fresh, unheld app to serve the same
    // content (#62; a deleted app's hold is `nameHold`). This is the early answer, so a held app is told so before it is
    // told its new name is taken; the one that counts is read below, once the app's own row is locked.
    if (await this.underReview((await this.getById(appId, q)) ?? app, q)) {
      throw new DomainError("held_for_review", 409, HELD_RENAME_MESSAGE);
    }
    const found = await this.getBySlug(newSlug, q);
    const holder = found && found.id !== appId ? found : null;
    if (holder && !(await this.nameReleasable(holder, app.owner_user_id, q))) {
      // Only the owner is told about their own deleted app's hold (the message says "an app you deleted"): an editor
      // of the live app, or anyone else, gets the plain taken-name error, so the hold isn't disclosed to them.
      const hold =
        holder.state === "deleted" && holder.owner_user_id === app.owner_user_id && actor.id === holder.owner_user_id
          ? await this.nameHold(holder, q)
          : null;
      if (hold === "review") throw new DomainError("name_held_for_review", 409, heldNameMessage(newSlug, hold));
      throw new DomainError("slug_in_use", 409, `Slug '${newSlug}' is already in use`);
    }
    const domains = await this.lockAppDomains(q, [app.env_id, ...(holder ? [holder.env_id] : [])]);
    // The app's own row, after the domains' (the order in store/deploy-fence.ts): the rename writes it below anyway. Not
    // every writer of a hold takes the owner's lock (a report's insert, a built site's content flag don't), so what
    // serializes them with this rename is this row: the flag is an UPDATE of it (`Releases.setContentFlag` locks it
    // first), and a report locks it `FOR SHARE` before its insert (`AbuseStore.createReport`: `abuse_reports.app_id`
    // has no foreign key to do that). A writer that committed first is read here, after the lock; one that comes later
    // waits for this rename to commit. An operator's quarantine and clearing hold the owner's lock, which is held here.
    await this.lockAppRowForRename(q, appId);
    const locked = (await this.getById(appId, q)) ?? app;
    if (await this.underReview(locked, q)) {
      throw new DomainError("held_for_review", 409, HELD_RENAME_MESSAGE);
    }
    // The reserved-name exception (an app keeps the reserved name it has) is judged on the name the app has now, under
    // its row's lock: the first read above predates it, and a rename of this same app that committed since (away from
    // the reserved name) has released it for good: this one can't take it back.
    if (isReservedSlug(newSlug) && newSlug !== locked.slug) throw reservedNameError(newSlug);
    const hostname = appHostname(newSlug, domains.get(app.env_id)!);
    if (holder) await this.releaseName(holder, actor, "human", q, domains.get(holder.env_id)!);
    await q.run(
      `UPDATE apps SET slug = ?, hostname = ?, acl_epoch = acl_epoch + 1,
         route_version = route_version + CASE WHEN hostname = ? THEN 0 ELSE 1 END,
         host_claim = CASE WHEN hostname = ? THEN host_claim ELSE ${NEXT_HOST_CLAIM} END
       WHERE id = ?`,
      newSlug,
      hostname,
      hostname,
      hostname,
      appId,
    );
    await this.audit.record(appId, actor.email, "human", "app.renamed", `Renamed app to ${newSlug} (${hostname})`, {}, q);
    return (await this.getById(appId, q))!;
  }

  /**
   * Postgres: locks the app's row `FOR UPDATE` until the transaction ends, the lock the rename's write of the unique
   * slug and hostname takes anyway (asked for at once, not upgraded from a weaker one). The statements after it read
   * what committed before the lock was granted. SQLite serializes write transactions.
   */
  private async lockAppRowForRename(q: DbQueries, appId: string): Promise<void> {
    if (this.db.kind !== "postgres") return;
    await q.get("SELECT 1 AS x FROM apps WHERE id = ? FOR UPDATE", appId);
  }

  async setLambdaArn(q: DbQueries, appId: string, lambdaArn: string): Promise<void> {
    await q.run("UPDATE apps SET lambda_arn = ? WHERE id = ?", lambdaArn, appId);
  }

  async setGitRepo(appId: string, repoUrl: string): Promise<void> {
    await this.db.run("UPDATE apps SET git_repo_url = ? WHERE id = ?", repoUrl.trim().replace(/\.git$/, ""), appId);
  }

  /**
   * The preview mirrors its parent: its visibility and grants (a full sync, `syncGrantsFromParent`: grants revoked on
   * the parent since are removed). Under the owner's account lock, the parent read after taking it, so a change of
   * the parent's sharing (which its previews follow) can't commit between the read and the copy. A deleted parent's
   * preview stays private. A deleted preview is left as it is. Only a real change bumps the preview's ACL epoch, is
   * audited and commits one ACL event with the copy (a restored preview is restored before its copy, so it gets its
   * event too). Returns whether anything changed. Deploys copy in their claim (`PrPreviews.claim`), under the PR's row
   * lock and generation check.
   */
  async copyAclToPreview(sourceAppId: string, previewAppId: string, q?: DbQueries): Promise<boolean> {
    if (!q) return this.db.transaction((tx) => this.copyAclToPreview(sourceAppId, previewAppId, tx));
    let src = await this.getById(sourceAppId, q);
    if (!src) return false;
    if (this.quotas) {
      await this.quotas.lock(q, src.owner_user_id);
      src = (await this.getById(sourceAppId, q))!;
    }
    const preview = await this.getById(previewAppId, q);
    // A deleted preview keeps the ACL it had (a restore copies again once it's live).
    if (!preview || preview.state === "deleted") return false;
    const parentDeleted = src.state === "deleted";
    let visibility: Visibility = parentDeleted ? "restricted" : src.visibility;
    let cappedByGuardrail = false;
    // The preview's own live release counts too: a flagged preview never inherits a public-like sharing.
    if (
      !parentDeleted &&
      this.abuse &&
      !(await this.abuse.canPreviewInheritVisibility(q, src, visibility, preview))
    ) {
      visibility = "restricted";
      cappedByGuardrail = true;
    }
    // A deleted parent's preview follows nothing (`previewOf`) and may have been shared on its own since: a copy
    // still queued then only keeps it private.
    const synced =
      parentDeleted ? { removed: [], upserted: [] } : await this.syncGrantsFromParent(q, src, previewAppId);
    const grantsChanged = synced.removed.length > 0 || synced.upserted.length > 0;
    const visibilityChanged = visibility !== preview.visibility;
    if (!visibilityChanged && !grantsChanged) return false;
    await q.run("UPDATE apps SET visibility = ?, acl_epoch = acl_epoch + 1 WHERE id = ?", visibility, previewAppId);
    // A deleted parent isn't named: the preview's editors read this log, and the preview no longer follows it.
    const message = parentDeleted
      ? `Visibility set to ${visibility} (its parent app was deleted)`
      : cappedByGuardrail
        ? `Visibility capped to ${visibility} (public sharing guardrail)`
        : !visibilityChanged
          ? `Grants synced with its parent app ${src.slug}`
          : `Visibility set to ${visibility}${grantsChanged ? " and grants synced" : ""} from its parent app ${src.slug}`;
    await this.audit.record(
      previewAppId,
      src.owner_email,
      "git",
      "app.share.updated",
      message,
      {
        ...(visibilityChanged ? { visibility } : {}),
        ...(grantsChanged ? synced : {}),
        ...(parentDeleted ? {} : { parent_app_id: src.id }),
      },
      q,
    );
    await this.publishAclInTx?.(q, previewAppId);
    return true;
  }

  manifest(app: AppRecord): Partial<EasierManifest> {
    return parseJsonOr<Partial<EasierManifest>>(app.manifest_json, {});
  }
}
