import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { EasierManifest } from "@easier/schema";
import type { ParsedEnvSchema } from "@easier/varlock-bridge";
import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { DomainError } from "../errors.ts";
import { contentFlaggedError, isPublicLikeVisibility } from "../guardrails.ts";
import { fileText, type DeployFiles } from "../files.ts";
import { currentRequestChannel } from "../request-channel.ts";
import {
  deploySuperseded,
  fenceHolds,
  lockAppRow,
  lockFenceHead,
  serializeFence,
  type DeployFence,
  type TxGuard,
} from "./deploy-fence.ts";
import type { AppConfig } from "./app-config.ts";
import type { Apps } from "./apps.ts";
import type { AuditLog } from "./audit.ts";
import { createStaticBuild } from "./builds.ts";
import type { Quotas } from "./quotas.ts";
import { makeId, type AppRecord, type ReleaseRecord, type UserRecord } from "./records.ts";

export const DYNAMIC_ENTRYPOINTS = ["server.ts", "index.ts", "server.js", "index.js", "app.py"] as const;

export function isDynamicRelease(files: DeployFiles): boolean {
  // A root index.html means index.js/index.ts are browser scripts, not server entrypoints.
  const entrypoints = "index.html" in files ? DYNAMIC_ENTRYPOINTS.filter((ep) => !ep.startsWith("index.")) : DYNAMIC_ENTRYPOINTS;
  return entrypoints.some((ep) => ep in files);
}

/** Source text that means a server app uses SQLite (drivers for Bun, Node, Python, libSQL, and our DB path var). */
const SQLITE_MARKERS = ["EASIER_DB_PATH", "bun:sqlite", "node:sqlite", "sqlite3", "better-sqlite3", "libsql"] as const;

/** The database engine a release of `app` made of `files` uses. */
export function releaseDbEngine(app: Pick<AppRecord, "db_engine">, files: DeployFiles): AppRecord["db_engine"] {
  const usesSqlite =
    isDynamicRelease(files) &&
    Object.values(files).some((bytes) => {
      const text = fileText(bytes);
      return text !== null && SQLITE_MARKERS.some((marker) => text.includes(marker));
    });
  return usesSqlite ? "sqlite" : app.db_engine;
}

/** Python frameworks whose pages talk to the browser over WebSockets (Lambda can't serve those; ECS can). */
const WEBSOCKET_FRAMEWORKS = ["streamlit", "gradio"] as const;
const FRAMEWORK_NAMES = WEBSOCKET_FRAMEWORKS.join("|");
/** A requirement naming the package (`streamlit`, `streamlit==1.3`, `Gradio[oauth]>=4`), not `streamlit-aggrid`. */
const REQUIREMENT = new RegExp(`^\\s*(?:${FRAMEWORK_NAMES})\\s*(?:$|[\\[<>=!~;@(\\s])`, "i");
/** A Poetry dependency key (`streamlit = "^1.30"`). */
const POETRY_KEY = new RegExp(`^(?:${FRAMEWORK_NAMES})$`, "i");
/** `import streamlit`, `import streamlit as st`, `import os, gradio`, `from gradio import Blocks` (not `streamlit_aggrid`). */
const PYTHON_IMPORT = new RegExp(
  `(?:^|;)[ \\t]*(?:from\\s+(?:${FRAMEWORK_NAMES})\\b|import\\s+(?:[\\w.]+(?:\\s+as\\s+\\w+)?\\s*,\\s*)*(?:${FRAMEWORK_NAMES})\\b)`,
  "m",
);

/** requirements.txt without its comments (`#` starts one at the line's start or after whitespace). */
const requirementLines = (text: string): string[] => text.split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, ""));

/**
 * Python source with its comments removed and every string replaced by `""`, so what's left is code only: an
 * `import streamlit` inside a docstring or a `"#"` before a real import on the same line can't fool the check. Newlines
 * inside triple-quoted strings are kept, so the code's lines stay lines.
 */
export function pythonCodeOnly(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i] as string;
    if (c === "#") {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (c === '"' || c === "'") {
      const quote = source.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let j = i + quote.length;
      while (j < source.length && !source.startsWith(quote, j)) {
        if (source[j] === "\\") {
          if (source[j + 1] === "\n") out += "\n";
          j += 2;
          continue;
        }
        if (source[j] === "\n") {
          if (quote.length === 1) break; // an unterminated one-line string ends with its line
          out += "\n";
        }
        j++;
      }
      i = source.startsWith(quote, j) ? j + quote.length : j;
      out += '""';
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** A TOML `key = value` (or `[section]`) entry; `value` is its raw text, comments removed, arrays and tables joined. */
interface TomlEntry {
  readonly section: string;
  readonly key: string;
  readonly value: string;
}

/** A tolerant TOML reader for what dependency detection needs (not a validator): entries with the table they sit in. */
function tomlEntries(text: string): TomlEntry[] {
  const entries: TomlEntry[] = [];
  let section = "";
  let i = 0;
  while (i < text.length) {
    // One logical line: it ends at a newline outside strings and brackets, so a multi-line array is one entry.
    let depth = 0;
    let line = "";
    while (i < text.length) {
      const c = text[i] as string;
      if (c === '"' || c === "'") {
        const quote = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
        let j = i + quote.length;
        while (j < text.length && !text.startsWith(quote, j)) {
          if (c === '"' && text[j] === "\\") j++;
          else if (quote.length === 1 && text[j] === "\n") break;
          j++;
        }
        const end = text.startsWith(quote, j) ? j + quote.length : j;
        line += text.slice(i, end);
        i = end;
      } else if (c === "#") {
        while (i < text.length && text[i] !== "\n") i++;
      } else {
        i++;
        if (c === "[" || c === "{") depth++;
        else if (c === "]" || c === "}") depth = Math.max(0, depth - 1);
        else if (c === "\n" && depth === 0) break;
        line += c;
      }
    }
    const trimmed = line.trim();
    const header = /^\[\[?\s*([^\[\]]+?)\s*\]\]?$/.exec(trimmed);
    if (header) {
      section = (header[1] as string).replace(/\s*\.\s*/g, ".").replace(/["']/g, "").toLowerCase();
      continue;
    }
    const pair = /^([^=]+?)\s*=\s*([\s\S]*)$/.exec(trimmed);
    if (pair) entries.push({ section, key: (pair[1] as string).replace(/["']/g, "").trim().toLowerCase(), value: pair[2] as string });
  }
  return entries;
}

/**
 * The requirement strings in a dependency value: its quoted strings, except an inline table's keys (`{ "streamlit" =
 * ["flask"] }` names a group) and `include-group` references (`{include-group = "streamlit"}`), which aren't packages.
 */
const tomlStrings = (value: string): string[] =>
  [...value.matchAll(/"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)'/g)]
    .filter((m) => {
      const before = value.slice(0, m.index);
      const after = value.slice(m.index + m[0].length);
      return !/^\s*=/.test(after) && !/["']?include-group["']?\s*=\s*$/i.test(before);
    })
    .map((m) => (m[1] ?? m[2]) as string);

/**
 * Whether a pyproject.toml declares Streamlit or Gradio as a dependency: in `[project].dependencies`,
 * `[project.optional-dependencies]`, `[dependency-groups]`, Poetry's dependency tables or uv's/PDM's dev dependencies.
 * Its name, description, keywords or any tool setting that merely mentions them don't count.
 */
function pyprojectNeedsWebSockets(text: string): boolean {
  return tomlEntries(text).some(({ section, key, value }) => {
    const requirementStrings =
      (section === "project" && (key === "dependencies" || key.startsWith("optional-dependencies"))) ||
      section === "project.optional-dependencies" ||
      section === "dependency-groups" ||
      section === "tool.pdm.dev-dependencies" ||
      (section === "tool.uv" && key === "dev-dependencies");
    if (requirementStrings) return tomlStrings(value).some((s) => REQUIREMENT.test(s));
    const poetryTable = /^tool\.poetry\.(?:dev-)?dependencies$/.test(section) || /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(section);
    return poetryTable && POETRY_KEY.test(key);
  });
}

/**
 * Whether a server release is a Python app that needs WebSockets: Streamlit or Gradio, named in `requirements.txt` or
 * `pyproject.toml` (as a dependency), or imported by a top-level `.py` file. Only the container tier (ECS) serves
 * WebSockets, so such a release runs there; the deploy is refused where it can't (`websocket_runtime_unavailable`).
 * Known gap: other dependency files (`uv.lock`, `Pipfile`, `setup.py`) aren't read.
 */
export function releaseNeedsWebSockets(files: DeployFiles): boolean {
  if (!isDynamicRelease(files)) return false;
  const text = (path: string): string | null => {
    const bytes = files[path];
    return bytes ? fileText(bytes) : null;
  };
  const requirements = text("requirements.txt");
  if (requirements !== null && requirementLines(requirements).some((line) => REQUIREMENT.test(line))) return true;
  const pyproject = text("pyproject.toml");
  if (pyproject !== null && pyprojectNeedsWebSockets(pyproject)) return true;
  return Object.entries(files).some(([path, bytes]) => {
    if (path.includes("/") || !path.endsWith(".py")) return false;
    const source = fileText(bytes);
    return source !== null && PYTHON_IMPORT.test(pythonCodeOnly(source));
  });
}

/** Releases each app keeps (the live one always among them); older ones are pruned (release-pruning.ts). */
export const KEPT_RELEASES = 10;
/**
 * A release not published yet is kept this long after its creation (its deploy may still be under way); a pruned
 * one still marked uploading (a control plane that stopped mid-upload) gets its files removed after this long. Well
 * past the upload deadline (`UPLOAD_DEADLINE_MS`, deploy.ts: 15 minutes): no upload is still running by then.
 */
export const UNPUBLISHED_GRACE_MS = 60 * 60_000;

export function releasePruned(release: Pick<ReleaseRecord, "seq_num">): DomainError {
  return new DomainError(
    "release_pruned",
    409,
    `Release #${release.seq_num} was removed: each app keeps its last ${KEPT_RELEASES} releases. Deploy your files again to bring it back.`,
  );
}

/**
 * A flagged release of the app that may still go live (not activated, not pruned, its upload or build in flight) and
 * whose findings `exceptFingerprint` (an operator's clearance) doesn't cover; null when there is none. While there is
 * one, the app's content flag is never lifted (`syncContentFlag`, `AbuseStore.clearAppContentFlag`).
 */
export async function pendingFlaggedRelease(
  q: DbQueries,
  appId: string,
  exceptFingerprint: string,
): Promise<{ readonly summary: string; readonly fingerprint: string } | null> {
  return q.get<{ summary: string; fingerprint: string }>(
    `SELECT r.content_flag_summary AS summary, r.content_flag_fingerprint AS fingerprint
     FROM releases r LEFT JOIN release_builds b ON b.release_id = r.id
     WHERE r.app_id = ? AND r.activated_at IS NULL AND r.pruned_at = 0
       AND r.content_flag_summary != '' AND r.content_flag_fingerprint != ?
       AND (b.release_id IS NULL OR b.status IN ('queued', 'building', 'deploying'))
     ORDER BY r.seq_num DESC LIMIT 1`,
    appId,
    exceptFingerprint,
  );
}

export class Releases {
  constructor(
    private readonly db: DbAdapter,
    private readonly apps: Apps,
    private readonly appConfig: AppConfig,
    private readonly audit: AuditLog,
    private readonly storageDir: string,
    private readonly quotas?: Quotas,
  ) {}

  /** The app's kept releases (pruned ones are gone: no rollback to them), newest first. */
  async list(appId: string): Promise<readonly ReleaseRecord[]> {
    return this.db.all<ReleaseRecord>(
      "SELECT * FROM releases WHERE app_id = ? AND pruned_at = 0 ORDER BY seq_num DESC LIMIT 20",
      appId,
    );
  }

  async get(appId: string, releaseId: string): Promise<ReleaseRecord | null> {
    return this.db.get<ReleaseRecord>("SELECT * FROM releases WHERE app_id = ? AND id = ?", appId, releaseId);
  }

  dir(appId: string, release: Pick<ReleaseRecord, "id" | "runtime_tier">): string {
    return join(this.storageDir, "apps", appId, release.runtime_tier === "static" ? "static" : "releases", release.id);
  }

  /**
   * Stages a release (files on disk + release row) WITHOUT activating it.
   * Callers publish artifacts (e.g. S3) and then call `activate`.
   */
  async create(
    app: AppRecord,
    actor: UserRecord,
    files: DeployFiles,
    options: {
      readonly actorType: "human" | "agent" | "git";
      readonly parsedEnvSchema?: ParsedEnvSchema;
      readonly manifest?: EasierManifest;
      /** Runtime of a server release (default `serverless`); `container` for SQLite apps on ECS. */
      readonly serverTier?: "serverless" | "container";
      /** Its files are about to be uploaded to the bucket (`markUploadSettled` once that finished or failed). */
      readonly uploading?: boolean;
      /**
       * The deploy-time scan's findings on it. Kept on the release and applied to the app in the same transaction,
       * under the owner's lock: from this commit on the app stays flagged while the release may go live
       * (`syncContentFlag`), and a release for an app public-like by now is refused (`content_flagged`).
       */
      readonly contentFlag?: { readonly summary: string; readonly fingerprint: string };
      /**
       * A deploy from GitHub's fence (store/deploy-fence.ts): checked in the creating transaction (a stale one creates
       * nothing: `deploy_superseded`), so fenced releases are numbered in the order their deploys were claimed, and
       * kept on the release, whose activation checks it again (`fenceHolds`).
       */
      readonly fence?: DeployFence;
      /**
       * While crons are scheduled: the release's crons (how many, the shortest interval), checked against the owner's
       * plan with the other quotas (`scheduled_crons`, `cron_min_interval_minutes`).
       */
      readonly crons?: { readonly count: number; readonly shortestMinutes: number | null };
      /**
       * `files` are the source of a static site that is built in CodeBuild (its output is published later, see
       * `replaceFiles`): the release's build is created with it, reserving the owner's build minutes like a server
       * release does. `outputKey` is where the build writes its output archive.
       */
      readonly staticBuild?: {
        readonly outputKey: string;
        /**
         * Refused (429 `too_many_builds`) when the owner already has this many builds of their other apps running
         * (this app's own in-flight builds are superseded by this one, so they don't count). Checked with the owner's
         * lock held, so concurrent deploys can't both pass.
         */
        readonly maxInFlightOfOwner?: number;
      };
    },
  ): Promise<ReleaseRecord> {
    const runtimeTier: AppRecord["runtime_tier"] = isDynamicRelease(files)
      ? (options.serverTier ?? "serverless")
      : "static";
    const dbEngine = releaseDbEngine(app, files);
    const releaseId = makeId("rel");
    const releaseDir = this.dir(app.id, { id: releaseId, runtime_tier: runtimeTier });

    const hash = createHash("sha256");
    const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
    for (const [relPath, bytes] of entries) {
      const dest = join(releaseDir, relPath);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bytes);
      hash.update(relPath);
      hash.update("\0");
      hash.update(bytes);
    }

    const base = {
      id: releaseId,
      app_id: app.id,
      created_by: actor.id,
      actor_type: options.actorType,
      source_hash: hash.digest("hex"),
      file_count: entries.length,
      runtime_tier: runtimeTier,
      db_engine: dbEngine,
      manifest_json: JSON.stringify(options.manifest ?? {}),
      env_schema_json: options.parsedEnvSchema ? JSON.stringify(options.parsedEnvSchema) : null,
      created_at: new Date().toISOString(),
    };

    const bytes = entries.reduce((sum, [, content]) => sum + content.byteLength, 0);
    try {
      await this.db.transaction(async (tx) => {
        // A preview's PR row first, like a PR event (store/deploy-fence.ts has the lock order).
        if (options.fence) await lockFenceHead(tx, serializeFence(options.fence), this.db.kind);
        // The owner's quotas (deploys per day, storage, build minutes; the app within the plan's apps after a downgrade)
        // are checked under their account's lock and commit with the release, so concurrent deploys can't both pass.
        await this.quotas?.lock(tx, app.owner_user_id);
        await this.quotas?.assertCanDeploy(
          tx,
          app.owner_user_id,
          {
            bytes,
            needsBuild: runtimeTier !== "static" || Boolean(options.staticBuild),
            ...(options.crons ? { crons: { appId: app.id, ...options.crons } } : {}),
          },
          { self: actor.id === app.owner_user_id },
          app,
        );
        // Atomic per-app counter: the row update serializes concurrent deploys on both SQLite and Postgres.
        const seq = await tx.get<{ release_seq: number | string }>(
          "UPDATE apps SET release_seq = release_seq + 1 WHERE id = ? RETURNING release_seq",
          app.id,
        );
        if (!seq) throw new DomainError("app_not_found", 404);
        if (!(await fenceHolds(tx, serializeFence(options.fence), this.db.kind))) throw deploySuperseded();
        await tx.run(
          `INSERT INTO releases (id, app_id, seq_num, created_by, actor_type, source_hash, file_count, runtime_tier, db_engine, manifest_json, env_schema_json, created_at, channel)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          base.id,
          base.app_id,
          Number(seq.release_seq),
          base.created_by,
          base.actor_type,
          base.source_hash,
          base.file_count,
          base.runtime_tier,
          base.db_engine,
          base.manifest_json,
          base.env_schema_json,
          base.created_at,
          // The deploy's channel for the activation funnel ('' from webhooks and background work).
          currentRequestChannel(),
        );
        await tx.run(
          "UPDATE releases SET bytes = ?, upload = ?, deploy_fence = ? WHERE id = ?",
          bytes,
          options.uploading ? "uploading" : "",
          serializeFence(options.fence),
          base.id,
        );
        if (options.contentFlag) await this.stageContentFlag(tx, app.id, base.id, options.contentFlag);
        if (options.staticBuild) {
          await createStaticBuild(tx, app.id, base.id, options.staticBuild.outputKey, {
            ownerId: app.owner_user_id,
            ...(options.staticBuild.maxInFlightOfOwner !== undefined ? { maxInFlight: options.staticBuild.maxInFlightOfOwner } : {}),
          });
        }
      });
    } catch (err) {
      rmSync(releaseDir, { recursive: true, force: true });
      throw err;
    }
    return (await this.get(app.id, releaseId))!;
  }

  /**
   * A built static site's output takes the place of the source the release was created with: its size, file count and
   * hash, and the files on disk. The owner's storage is checked again with the new size (402 `storage_bytes`; nothing
   * changes then). Only for a release not published or pruned yet. With `guard`, only while it holds inside the
   * transaction (else nothing changes and the answer is null): the build the output came from was superseded meanwhile.
   * Its locks are taken in the fence's order (store/deploy-fence.ts): the guard's first (a preview's PR row), the
   * owner's, the app's, then the guard reads its fence.
   */
  async replaceFiles(
    app: AppRecord,
    release: ReleaseRecord,
    files: DeployFiles,
    actor: UserRecord,
    guard?: TxGuard,
  ): Promise<ReleaseRecord | null> {
    const hash = createHash("sha256");
    const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
    for (const [relPath, bytes] of entries) {
      hash.update(relPath);
      hash.update("\0");
      hash.update(bytes);
    }
    const bytes = entries.reduce((sum, [, content]) => sum + content.byteLength, 0);
    const replaced = await this.db.transaction(async (tx) => {
      await guard?.lockFirst(tx);
      await this.quotas?.lock(tx, app.owner_user_id);
      if (guard) {
        await lockAppRow(tx, app.id);
        if (!(await guard.holds(tx))) return false;
      }
      const { changes } = await tx.run(
        `UPDATE releases SET bytes = ?, file_count = ?, source_hash = ?
         WHERE id = ? AND pruned_at = 0 AND activated_at IS NULL`,
        bytes,
        entries.length,
        hash.digest("hex"),
        release.id,
      );
      if (changes !== 1) throw releasePruned(release);
      await this.quotas?.assertStorageWithin(tx, app.owner_user_id, bytes, { self: actor.id === app.owner_user_id });
      return true;
    });
    if (!replaced) return null;
    const releaseDir = this.dir(app.id, release);
    rmSync(releaseDir, { recursive: true, force: true });
    for (const [relPath, content] of entries) {
      const dest = join(releaseDir, relPath);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content);
    }
    return (await this.get(app.id, release.id))!;
  }

  /**
   * The release's files are about to go to the bucket (it didn't start as an upload, or an earlier attempt of the
   * upload failed): until `markUploadSettled`, its cleanup waits, as for any release recorded as uploading from its
   * creation.
   */
  async markUploading(releaseId: string): Promise<void> {
    await this.db.run("UPDATE releases SET upload = 'uploading' WHERE id = ? AND upload IN ('', 'failed')", releaseId);
  }

  /**
   * The scan's findings on a release already created (a built site's output): kept on it and applied to the app under
   * the owner's lock, as when the release is created with them. Throws `content_flagged` for an app that is public-like.
   * With `guard`, only while it holds inside the transaction; false when it didn't (nothing changed). The guard's first
   * lock (a preview's PR row) comes before the app's row, as everywhere (store/deploy-fence.ts).
   */
  async setContentFlag(
    release: ReleaseRecord,
    flag: { readonly summary: string; readonly fingerprint: string },
    guard?: TxGuard,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await guard?.lockFirst(tx);
      await lockAppRow(tx, release.app_id);
      // Superseded meanwhile (`guard`): the app is left as it is, whatever the output holds.
      if (guard && !(await guard.holds(tx))) return false;
      await this.stageContentFlag(tx, release.app_id, release.id, flag);
      return true;
    });
  }

  /**
   * Prunes the app's releases beyond the kept ones (`KEPT_RELEASES`: the live one and the most recent other published
   * ones; releases created in the last hour and not published yet, and any a build, the Lambda function or the ECS
   * service still uses or a queued op targets, are kept too). A deleted app keeps none. Under the app's
   * row lock, like activation (`markActive`), so a release never goes live while it's pruned. Returns the releases
   * pruned now, and every pruned release whose artifacts aren't removed yet (these included).
   */
  async markPruned(
    appId: string,
    now = Date.now(),
  ): Promise<{ readonly app: AppRecord; readonly pruned: readonly ReleaseRecord[]; readonly pending: readonly ReleaseRecord[] } | null> {
    return this.db.transaction(async (tx) => {
      await tx.run("UPDATE apps SET release_seq = release_seq WHERE id = ?", appId);
      const app = await this.apps.getById(appId, tx);
      if (!app) return null;
      const kept = await tx.all<ReleaseRecord>(
        "SELECT * FROM releases WHERE app_id = ? AND pruned_at = 0 ORDER BY seq_num DESC",
        appId,
      );
      const keep = new Set<string>();
      if (app.state !== "deleted") {
        // The live release and the most recent other published ones (the rollback targets): a release not published
        // yet never takes a rollback target's place. One created lately (its files being uploaded, its build being
        // started) is kept as well; an older one never went live and never will (a failed or abandoned deploy).
        if (app.active_release_id) keep.add(app.active_release_id);
        for (const r of kept) {
          if (keep.size >= KEPT_RELEASES) break;
          if (r.activated_at !== null) keep.add(r.id);
        }
        for (const r of kept) {
          if (r.activated_at === null && now - Date.parse(r.created_at) < UNPUBLISHED_GRACE_MS) keep.add(r.id);
        }
        const inUse = await tx.all<{ id: string }>(
          `SELECT release_id AS id FROM release_builds WHERE app_id = ? AND status IN ('queued', 'building', 'deploying')
           UNION SELECT target_release_id FROM container_services WHERE app_id = ?
           UNION SELECT serving_release_id FROM container_services WHERE app_id = ?
           UNION SELECT next_release_id FROM container_services WHERE app_id = ?
           UNION SELECT deployed_release_id FROM lambda_functions WHERE app_id = ?`,
          appId,
          appId,
          appId,
          appId,
          appId,
        );
        for (const r of inUse) keep.add(r.id);
      }
      const pruned: ReleaseRecord[] = [];
      for (const r of kept) {
        if (keep.has(r.id)) continue;
        const { changes } = await tx.run("UPDATE releases SET pruned_at = ? WHERE id = ? AND pruned_at = 0", now, r.id);
        if (changes === 1) pruned.push(r);
      }
      const pending = await tx.all<ReleaseRecord>(
        "SELECT * FROM releases WHERE app_id = ? AND pruned_at > 0 AND artifacts_removed_at = 0 ORDER BY seq_num",
        appId,
      );
      return { app, pruned, pending };
    });
  }

  /** The release's upload finished (`ok`) or failed: its files can be cleaned up once it's pruned. */
  async markUploadSettled(releaseId: string, ok = true): Promise<void> {
    await this.db.run(
      "UPDATE releases SET upload = ? WHERE id = ? AND upload = 'uploading'",
      ok ? "settled" : "failed",
      releaseId,
    );
  }

  /** Removed releases with an upload whose prefix wasn't checked again after the upload window (late writes). */
  async unverifiedRemovals(appId: string): Promise<readonly ReleaseRecord[]> {
    return this.db.all<ReleaseRecord>(
      `SELECT * FROM releases
       WHERE app_id = ? AND artifacts_removed_at > 0 AND artifacts_verified_at = 0 AND upload != ''`,
      appId,
    );
  }

  /** Files showed up under a removed release (a late write): it counts as storage again until they're removed. */
  async markArtifactsPresent(releaseId: string): Promise<void> {
    await this.db.run("UPDATE releases SET artifacts_removed_at = 0 WHERE id = ? AND pruned_at > 0", releaseId);
  }

  /** The removed release's prefix was found empty after its upload window: no later check needed. */
  async markArtifactsVerified(releaseId: string, now = Date.now()): Promise<void> {
    await this.db.run(
      "UPDATE releases SET artifacts_verified_at = ? WHERE id = ? AND artifacts_removed_at > 0",
      now,
      releaseId,
    );
  }

  /** A pruned release's artifacts are gone: it no longer counts as storage. */
  async markArtifactsRemoved(releaseId: string, now = Date.now()): Promise<void> {
    await this.db.run(
      "UPDATE releases SET artifacts_removed_at = ? WHERE id = ? AND pruned_at > 0 AND artifacts_removed_at = 0",
      now,
      releaseId,
    );
  }

  /** Removes a staged release that was never activated (e.g. its artifact upload failed). */
  async discard(release: ReleaseRecord, now = Date.now()): Promise<void> {
    // One whose upload started may have files in the bucket: its row stays as their cleanup record, pruned (never
    // live, no rollback), until the pruner removed them once the upload settled; it counts as storage until then.
    const kept = await this.db.run(
      `UPDATE releases SET pruned_at = CASE WHEN pruned_at = 0 THEN ? ELSE pruned_at END
       WHERE id = ? AND upload != '' AND id NOT IN (SELECT active_release_id FROM apps WHERE id = ?)`,
      now,
      release.id,
      release.app_id,
    );
    if (kept.changes === 1) return;
    const deleted = await this.db.run(
      "DELETE FROM releases WHERE id = ? AND upload = '' AND id NOT IN (SELECT active_release_id FROM apps WHERE id = ?)",
      release.id,
      release.app_id,
    );
    // Keep the artifacts of a release the app already points at.
    if (deleted.changes === 1) rmSync(this.dir(release.app_id, release), { recursive: true, force: true });
  }

  /** Points the app at `release`, restoring that release's runtime tier, db engine, manifest and env schema. */
  async activate(
    app: AppRecord,
    release: ReleaseRecord,
    actor: UserRecord,
    actorType: "human" | "agent" | "git",
    kind: "deployed" | "rolled_back",
    /** Runs inside the activation transaction (e.g. to switch the app's Lambda version along with it). */
    duringActivate?: (tx: DbQueries) => Promise<void>,
  ): Promise<AppRecord> {
    const updated = await this.db.transaction(async (tx) => {
      // A deploy's fence (checked by `duringActivate`) is locked in its order: a preview's PR row before the app's row.
      if (kind === "deployed") await this.lockFenceHead(tx, release);
      const next = await this.markActive(tx, app, release);
      await duringActivate?.(tx);
      await this.recordActivated(tx, next, release, actor, actorType, kind);
      return (await this.apps.getById(app.id, tx))!;
    });
    await this.appConfig.writeRuntimeConfig(updated);
    return updated;
  }

  /**
   * Whether `release` may still go live as a deploy, read through `q` (the activation's transaction): its deploy's
   * fence (store/deploy-fence.ts) still holds, or it has none. Rollbacks don't ask: a person chose that release.
   */
  async fenceHolds(q: DbQueries, release: ReleaseRecord): Promise<boolean> {
    return fenceHolds(q, await this.storedFence(q, release), this.db.kind);
  }

  /**
   * Takes the locks an activation of `release` needs before its fence is read, in the order every path takes them
   * (store/deploy-fence.ts): a preview's PR row (Postgres), then the app's row (as `markActive` does). Call it first in
   * the activating transaction, then `fenceHolds`.
   */
  async lockForActivation(q: DbQueries, release: ReleaseRecord): Promise<void> {
    await this.lockFenceHead(q, release);
    await q.run("UPDATE apps SET release_seq = release_seq WHERE id = ?", release.app_id);
  }

  /**
   * Takes the first lock of `release`'s deploy fence (a preview's PR row; nothing for another fence or on SQLite): a
   * transaction that reads the fence takes it before the owner's and the app's rows (store/deploy-fence.ts).
   */
  async lockFenceHead(q: DbQueries, release: ReleaseRecord): Promise<void> {
    if (this.db.kind !== "postgres") return;
    await lockFenceHead(q, await this.storedFence(q, release), this.db.kind);
  }

  private async storedFence(q: DbQueries, release: ReleaseRecord): Promise<string> {
    const row = await q.get<{ deploy_fence: string | null }>("SELECT deploy_fence FROM releases WHERE id = ?", release.id);
    return row?.deploy_fence ?? "";
  }

  /** The database half of `activate`, for callers committing it atomically with their own changes. */
  async markActive(q: DbQueries, app: AppRecord, release: ReleaseRecord): Promise<AppRecord> {
    // Only the active release is backfilled for legacy rows; it already matches the app's values.
    const legacy = release.runtime_tier === null;
    // The app's row first (like the pruner, which then reads the active release): a release is never pruned while it
    // goes live, and a pruned one (its artifacts gone) never goes live.
    await q.run("UPDATE apps SET release_seq = release_seq WHERE id = ?", app.id);
    const marked = await q.run(
      "UPDATE releases SET activated_at = COALESCE(activated_at, ?) WHERE id = ? AND pruned_at = 0",
      new Date().toISOString(),
      release.id,
    );
    if (marked.changes !== 1) throw releasePruned(release);
    await q.run(
      `UPDATE apps SET active_release_id = ?, runtime_tier = ?, db_engine = ?, manifest_json = ?, env_schema_json = ?,
         state = CASE WHEN state = 'creating' THEN 'active' ELSE state END
       WHERE id = ?`,
      release.id,
      legacy ? app.runtime_tier : release.runtime_tier,
      legacy ? app.db_engine : release.db_engine,
      legacy ? app.manifest_json : (release.manifest_json ?? "{}"),
      legacy ? app.env_schema_json : release.env_schema_json,
      app.id,
    );
    await this.syncContentFlag(q, app.id, release.id);
    return (await this.apps.getById(app.id, q))!;
  }

  private async stageContentFlag(
    tx: DbQueries,
    appId: string,
    releaseId: string,
    flag: { readonly summary: string; readonly fingerprint: string },
  ): Promise<void> {
    const summary = flag.summary.slice(0, 500);
    await tx.run(
      "UPDATE releases SET content_flag_summary = ?, content_flag_fingerprint = ? WHERE id = ?",
      summary,
      flag.fingerprint,
      releaseId,
    );
    const app = await this.apps.getById(appId, tx);
    if (!app || (flag.fingerprint !== "" && (app.content_cleared_fingerprint ?? "") === flag.fingerprint)) return;
    if (isPublicLikeVisibility(app.visibility, app.org_domain)) {
      throw contentFlaggedError({ summary, context: "deploy" });
    }
    await tx.run(
      `UPDATE apps SET content_flagged_at = ?, content_flag_summary = ?, content_flag_fingerprint = ?
       WHERE id = ? AND content_flagged_at = 0`,
      Date.now(),
      summary,
      flag.fingerprint,
      appId,
    );
  }

  /**
   * The app's automated content flag follows its live release (every activation path: deploy, build, task, rollback):
   * a clean release lifts it, a flagged one sets it with its findings — unless an operator cleared exactly those.
   * Never lifted while another flagged, uncleared release of the app may still go live (its upload or build in
   * flight): the app stays unwidenable until that one is done, whatever finishes first.
   */
  private async syncContentFlag(q: DbQueries, appId: string, releaseId: string): Promise<void> {
    const row = await q.get<{ content_flag_summary: string | null; content_flag_fingerprint: string | null }>(
      "SELECT content_flag_summary, content_flag_fingerprint FROM releases WHERE id = ?",
      releaseId,
    );
    const pendingFlagged = `EXISTS (
      SELECT 1 FROM releases r LEFT JOIN release_builds b ON b.release_id = r.id
      WHERE r.app_id = apps.id AND r.id != ? AND r.activated_at IS NULL AND r.pruned_at = 0
        AND r.content_flag_summary != '' AND r.content_flag_fingerprint != apps.content_cleared_fingerprint
        AND (b.release_id IS NULL OR b.status IN ('queued', 'building', 'deploying')))`;
    const summary = row?.content_flag_summary ?? "";
    if (!summary) {
      await q.run(
        `UPDATE apps SET content_flagged_at = 0, content_flag_summary = '', content_flag_fingerprint = ''
         WHERE id = ? AND content_flagged_at > 0 AND NOT ${pendingFlagged}`,
        appId,
        releaseId,
      );
      return;
    }
    const fingerprint = row?.content_flag_fingerprint || summary;
    await q.run(
      `UPDATE apps SET
         content_flagged_at = CASE WHEN content_cleared_fingerprint = ? AND NOT ${pendingFlagged} THEN 0
                                   WHEN content_flagged_at > 0 THEN content_flagged_at ELSE ? END,
         content_flag_summary = CASE WHEN content_cleared_fingerprint = ? AND ${pendingFlagged} THEN content_flag_summary
                                     ELSE ? END,
         content_flag_fingerprint = CASE WHEN content_cleared_fingerprint = ? AND ${pendingFlagged}
                                         THEN content_flag_fingerprint ELSE ? END
       WHERE id = ?`,
      fingerprint,
      releaseId,
      Date.now(),
      fingerprint,
      releaseId,
      summary,
      fingerprint,
      releaseId,
      fingerprint,
      appId,
    );
  }



  /** The activation's audit event, through `q` so it commits with the activation. */
  async recordActivated(
    q: DbQueries,
    updated: AppRecord,
    release: ReleaseRecord,
    actor: UserRecord,
    actorType: "human" | "agent" | "git",
    kind: "deployed" | "rolled_back",
  ): Promise<void> {
    const tier = updated.runtime_tier;
    await this.audit.record(
      updated.id,
      actor.email,
      actorType,
      kind === "deployed" ? "app.deployed" : "app.rolled_back",
      kind === "deployed"
        ? `Deployed ${tier} release #${release.seq_num} (${release.file_count} files${updated.db_engine === "sqlite" ? ", sqlite" : ""}) via ${actorType}`
        : `Rolled back to release #${release.seq_num} (${release.id})`,
      {
        release_id: release.id,
        seq_num: release.seq_num,
        file_count: release.file_count,
        runtime_tier: tier,
        db_engine: updated.db_engine,
      },
      q,
    );
  }

  async rollback(
    app: AppRecord,
    actor: UserRecord,
    actorType: "human" | "agent",
    targetReleaseId?: string,
    hooks: {
      /** Runs before the target is activated; throwing refuses the rollback. */
      readonly beforeActivate?: (target: ReleaseRecord) => Promise<void>;
      /** Runs inside the activation transaction. */
      readonly duringActivate?: (tx: DbQueries, target: ReleaseRecord) => Promise<void>;
      /**
       * Runs after `beforeActivate`; true means the caller took over and activates the target itself later (a container
       * release goes live once its task serves it), so nothing is activated now.
       */
      readonly deferActivation?: (target: ReleaseRecord) => Promise<boolean>;
    } = {},
  ): Promise<{ readonly app: AppRecord; readonly release: ReleaseRecord; readonly deferred: boolean }> {
    let target: ReleaseRecord | null;
    if (targetReleaseId) {
      target = await this.get(app.id, targetReleaseId);
      if (target && target.activated_at === null) {
        throw new DomainError("release_not_published", 409, "That release was never successfully published");
      }
      if (target && Number(target.pruned_at ?? 0) > 0) throw releasePruned(target);
    } else {
      const active = app.active_release_id ? await this.get(app.id, app.active_release_id) : null;
      target = await this.db.get<ReleaseRecord>(
        "SELECT * FROM releases WHERE app_id = ? AND seq_num < ? AND activated_at IS NOT NULL AND pruned_at = 0 ORDER BY seq_num DESC LIMIT 1",
        app.id,
        active ? Number(active.seq_num) : Number.MAX_SAFE_INTEGER,
      );
    }
    if (!target || target.id === app.active_release_id) {
      throw new DomainError("no_previous_release", 400, "No previous release available to roll back to");
    }
    if (target.runtime_tier === null) {
      target = this.inferLegacyReleaseTier(target, app);
    }
    const chosen = target;
    await hooks.beforeActivate?.(chosen);
    if (await hooks.deferActivation?.(chosen)) return { app, release: chosen, deferred: true };
    const during = hooks.duringActivate;
    const updated = await this.activate(
      app,
      chosen,
      actor,
      actorType,
      "rolled_back",
      during && ((tx) => during(tx, chosen)),
    );
    return { app: updated, release: chosen, deferred: false };
  }

  /**
   * Releases created before per-release metadata only reveal their tier through where their
   * artifacts were written. Refuse rather than guess when that can't be determined locally.
   */
  private inferLegacyReleaseTier(release: ReleaseRecord, app: AppRecord): ReleaseRecord {
    const appDir = join(this.storageDir, "apps", release.app_id);
    const isStatic = existsSync(join(appDir, "static", release.id));
    const isDynamic = existsSync(join(appDir, "releases", release.id));
    if (isStatic === isDynamic) {
      throw new DomainError(
        "release_metadata_unknown",
        409,
        "This release predates rollback metadata and its runtime can't be determined; redeploy it instead.",
      );
    }
    // Manifest/env schema of legacy releases weren't recorded; keep the app's current ones.
    return {
      ...release,
      runtime_tier: isStatic ? "static" : "serverless",
      db_engine: isStatic ? "none" : app.db_engine,
      manifest_json: app.manifest_json,
      env_schema_json: app.env_schema_json,
    };
  }
}
