import { Tabs } from "@kobalte/core/tabs";
import { useNavigate } from "@solidjs/router";
import Database from "lucide-solid/icons/database";
import FileCode from "lucide-solid/icons/file-code";
import FolderUp from "lucide-solid/icons/folder-up";
import GitBranch from "lucide-solid/icons/git-branch";
import Terminal from "lucide-solid/icons/terminal";
import Upload from "lucide-solid/icons/upload";
import { createComputed, createEffect, createMemo, createSignal, For, Match, on, Show, Switch } from "solid-js";
import { type AppSummary, SAMPLE_FULLSTACK_SQLITE_SERVER, SAMPLE_PROTOTYPE_HTML } from "../apps.ts";
import {
  deployBodyBytes,
  dragHasFiles,
  droppedFiles,
  encodeFile,
  planUpload,
  UPLOAD_LIMITS,
  uploadBudgetError,
  type DeployFiles,
  type UploadPlan,
} from "../files.ts";
import { type DeployProblem, localProblem } from "./deploy-errors.ts";
import { loadGithub } from "./GithubPanel.tsx";
import {
  canManage,
  filterRepositories,
  type GithubRepository,
  type GithubState,
  isGithubRepoUrl,
  isValidBranchName,
  slugFromRepository,
  slugFromRepoUrl,
  slugify,
} from "./model.ts";
import { type DeploySource, type DeployStep, useStore } from "./store.ts";
import { Badge, Button, Callout, CodeLine, Field, Modal, Spinner } from "./ui.tsx";

type Picked = File & { readonly relativePath?: string };
type Method = "upload" | "github" | "starter" | "cli";

/** How many repositories the list shows at once; a search narrows the rest. */
const REPO_LIST_LIMIT = 50;

/** Files dropped on the apps page, handed to the dialog it opens. */
export interface DroppedFiles {
  readonly files: readonly Picked[];
  /** Folders not walked (.git, node_modules…). */
  readonly skipped: number;
  /** The folder walk stopped at the files limit: more was dropped than `files` holds. */
  readonly truncated: boolean;
  /** Reading the drop failed: `files` is empty because of that, not because nothing was dropped. */
  readonly failed?: boolean;
}

const DROP_READ_FAILED = ["Couldn't read what you dropped", "Drop it again, or use Choose folder instead."] as const;

/** Why what was picked can't be deployed, or null when it can. `empty` words an empty pick (after a pick, or on Deploy). */
function planProblem(p: UploadPlan<Picked>, truncated: boolean, empty: readonly [string, string]): DeployProblem | null {
  // A walk cut short at the limit is too many files, even when leaving out env files brings the rest under it.
  if (truncated) {
    return localProblem(
      "Too big to upload from the browser",
      `That's more than ${UPLOAD_LIMITS.files} files; a release can have at most ${UPLOAD_LIMITS.files}. Deploy it with the CLI instead.`,
    );
  }
  if (p.kind === "empty") return localProblem(...empty);
  if (p.kind === "clash") {
    return localProblem(
      "Drop one folder, or files from one folder",
      `Two of the files you picked would both be published as ${p.path}. Pick the folder that holds your app's files, or the files inside it.`,
    );
  }
  const tooBig = uploadBudgetError(p);
  return tooBig ? localProblem("Too big to upload from the browser", tooBig) : null;
}

/** Where a deploy is, for the progress bar: reading the files (`done` of `total`), then each API step. */
type Progress = { readonly step: "reading"; readonly done: number; readonly total: number } | { readonly step: DeployStep };

function progressText(p: Progress, method: Method): string {
  switch (p.step) {
    case "reading":
      return "Reading your files…";
    case "creating":
      return "Setting up the app…";
    case "uploading":
      return method === "github" ? "Downloading from GitHub and publishing…" : "Uploading and publishing…";
    case "linking":
      return "Linking the repository and starting its first deploy…";
  }
}

function pickedFrom(list: FileList | null): Picked[] {
  return Array.from(list ?? []).map((f) =>
    Object.assign(f, { relativePath: (f as File & { webkitRelativePath?: string }).webkitRelativePath || undefined }),
  );
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function NewAppDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly returnFocusTo?: () => HTMLElement | null | undefined;
  /** Files dropped on the page that opened the dialog: picked already, ready to deploy. */
  readonly dropped?: DroppedFiles | null;
  /** A connected repository chosen elsewhere (Settings → GitHub): opens on the GitHub tab with it selected. */
  readonly repository?: GithubRepository | null;
  /**
   * An app to deploy a new version of (its page's "Deploy new version"): only Upload, no name to pick, and the release
   * goes straight to that app.
   */
  readonly target?: AppSummary | null;
}) {
  const store = useStore();
  const navigate = useNavigate();
  const [method, setMethod] = createSignal<Method>("upload");
  const [name, setName] = createSignal("");
  const [nameTouched, setNameTouched] = createSignal(false);
  const [plan, setPlan] = createSignal<UploadPlan<Picked>>({ kind: "empty" });
  const [repo, setRepo] = createSignal("");
  const [starter, setStarter] = createSignal<"static" | "sqlite">("static");
  const [dragging, setDragging] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  /** A dropped folder is being read: its files aren't picked yet. */
  const [reading, setReading] = createSignal(false);
  /** The last pick was a folder walk cut short at the files limit. */
  const [truncated, setTruncated] = createSignal(false);
  /**
   * Bumped by every new pick, drop and reset: a slow folder read that finishes after one of those is stale, and drops
   * its result instead of replacing the newer pick (or filling a dialog closed and opened again since).
   */
  let generation = 0;
  const [progress, setProgress] = createSignal<Progress | null>(null);
  const [errors, setErrors] = createSignal<{ name?: string; repo?: string; branch?: string }>({});
  /** What stops the deploy, and what to do about it: one box, announced once. */
  const [problem, setProblem] = createSignal<DeployProblem | null>(null);

  // GitHub deploys (docs/operations/github-app.md): asked when the dialog opens. undefined: still asking; null: not
  // available here (not configured, or the API didn't answer), so the tab only takes a public repository's address.
  const [github, setGithub] = createSignal<GithubState | null | undefined>(undefined);
  const [selected, setSelected] = createSignal<GithubRepository | null>(null);
  const [branch, setBranch] = createSignal("");
  const [repoQuery, setRepoQuery] = createSignal("");
  /** Connected, but deploying a public repository by its address once instead of from the list. */
  const [byAddress, setByAddress] = createSignal(false);
  /** An app this dialog created whose link failed: a retry under the same name links it instead of creating another. */
  const [unlinked, setUnlinked] = createSignal<AppSummary | null>(null);

  const connected = () => github()?.connection ?? null;
  /** Whether Deploy creates the app from a connected repository (rather than cloning a public address, or other tabs). */
  const fromRepository = () => method() === "github" && !!connected() && !byAddress();
  /** The app this dialog deploys a new version of, or null for a new app. */
  const updating = () => props.target ?? null;
  /** The name Deploy uses: the one typed, or the starter's. */
  const slugToDeploy = () =>
    slugify(name() || (method() === "starter" ? (starter() === "static" ? "team-kpi-pulse" : "standup-notes") : ""));
  /**
   * One of your apps (or one you can edit) already has the name typed: deploying replaces what it serves. Said before
   * Deploy, since a dropped folder's name is suggested and can match an app made from it before.
   */
  const existing = createMemo(() => {
    if (updating() || fromRepository() || method() === "cli") return null;
    const slug = slugToDeploy();
    return slug.length >= 3 ? (store.apps().find((a) => a.slug === slug && canManage(a)) ?? null) : null;
  });
  const repositories = createMemo(() =>
    filterRepositories(github()?.repositories ?? [], repoQuery(), REPO_LIST_LIMIT, selected()),
  );
  // Switching between the list and the public address replaces the view the focus was in: it moves to the new view's first field.
  let searchInput: HTMLInputElement | undefined;
  let addressInput: HTMLInputElement | undefined;
  const showAddress = (byAddr: boolean) => {
    setByAddress(byAddr);
    queueMicrotask(() => (byAddr ? addressInput : searchInput)?.focus());
  };

  createEffect(
    on(
      () => props.open,
      (open) => {
        if (!open) return;
        setGithub(undefined);
        void loadGithub().then((state) => setGithub(state?.enabled ? state : null));
      },
    ),
  );

  const chooseRepository = (repo: GithubRepository) => {
    setSelected(repo);
    setBranch(repo.default_branch);
    setErrors((e) => ({ ...e, repo: undefined, branch: undefined }));
    suggest(slugFromRepository(repo.full_name));
  };

  // Opened from Settings → GitHub: start on the GitHub tab with that repository chosen.
  createComputed(
    on([() => props.open, () => props.repository], ([open, repository]) => {
      if (!open || !repository) return;
      setMethod("github");
      setByAddress(false);
      chooseRepository(repository);
    }),
  );

  const reset = () => {
    setSelected(null);
    setBranch("");
    setRepoQuery("");
    setByAddress(false);
    setUnlinked(null);
    generation++;
    setReading(false);
    setTruncated(false);
    setName("");
    setNameTouched(false);
    setPlan({ kind: "empty" });
    setRepo("");
    setErrors({});
    setProblem(null);
    setBusy(false);
    setProgress(null);
  };

  const suggest = (suggestion: string) => {
    if (!nameTouched() && suggestion) setName(slugify(suggestion));
  };

  const pickFiles = (dropped: DroppedFiles) => {
    setReading(false);
    if (dropped.failed) {
      setPlan({ kind: "empty" });
      setTruncated(false);
      setProblem(localProblem(...DROP_READ_FAILED));
      return;
    }
    const planned = planUpload(dropped.files);
    const next = planned.kind === "files" ? { ...planned, skipped: planned.skipped + dropped.skipped } : planned;
    setPlan(next);
    setTruncated(dropped.truncated);
    setProblem(
      planProblem(next, dropped.truncated, [
        "Nothing to deploy in that selection",
        "Pick the folder that holds your app's files (for a website, the one with index.html), a .zip of it, or an .html file.",
      ]),
    );
    if (next.kind === "files" || next.kind === "zip") suggest(next.suggestedName);
  };
  const pick = (list: FileList | null) => {
    generation++;
    pickFiles({ files: pickedFrom(list), skipped: 0, truncated: false });
  };

  // Opened to deploy a new version of an app: only the Upload tab applies.
  createComputed(
    on([() => props.open, () => props.target], ([open, target]) => {
      if (open && target) setMethod("upload");
    }),
  );

  // Opened by a drop on the apps page: start from what was dropped.
  createComputed(
    on([() => props.open, () => props.dropped], ([open, dropped]) => {
      if (!open || !dropped) return;
      generation++;
      setMethod("upload");
      pickFiles(dropped);
    }),
  );

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (busy()) return;
    setMethod("upload");
    const gen = ++generation;
    setReading(true);
    void droppedFiles(e.dataTransfer ?? null).then(
      (dropped) => {
        if (gen === generation) pickFiles(dropped);
      },
      () => {
        if (gen === generation) pickFiles({ files: [], skipped: 0, truncated: false, failed: true });
      },
    );
  };

  /** Reads the picked files into a deploy source; throws a `DeployProblem` when that fails. */
  const readUpload = async (p: UploadPlan<Picked>): Promise<DeploySource | null> => {
    // Limits first, so an oversized pick is never read into memory.
    const tooBig = uploadBudgetError(p);
    if (tooBig) throw localProblem("Too big to upload from the browser", tooBig);
    if (p.kind === "empty" || p.kind === "clash") return null;
    let source: DeploySource;
    try {
      if (p.kind === "zip") {
        setProgress({ step: "reading", done: 0, total: 1 });
        source = { kind: "zip", zip: await p.file.arrayBuffer() };
      } else {
        const files: DeployFiles = {};
        let done = 0;
        for (const [path, file] of p.files) {
          setProgress({ step: "reading", done: done++, total: p.files.size });
          files[path] = await encodeFile(file);
        }
        source = { kind: "files", files };
      }
    } catch (err) {
      const detail = err instanceof Error && err.message ? ` (${err.message})` : "";
      throw localProblem("Couldn't read the files you picked", `Pick them again and retry${detail}.`);
    }
    if (source.kind === "files" && deployBodyBytes(source.files) > UPLOAD_LIMITS.deployBodyBytes) {
      throw localProblem(
        "Too big to upload from the browser",
        "Those files are too large to upload from the browser. Upload a .zip or deploy with the CLI instead.",
      );
    }
    return source;
  };

  const selectionSummary = () => {
    if (reading()) return "Reading what you dropped…";
    const p = plan();
    if (p.kind === "zip") return `${p.file.name} · ${formatBytes(p.file.size)}`;
    if (p.kind === "files") {
      const size = [...p.files.values()].reduce((n, f) => n + f.size, 0);
      const skipped = p.skipped ? ` · ${p.skipped} skipped (dependencies, .git, local env files)` : "";
      return `${p.files.size} file${p.files.size === 1 ? "" : "s"} · ${formatBytes(size)}${skipped}`;
    }
    return "";
  };

  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    const m = method();
    if (m === "cli" || busy() || reading()) return;
    const target = updating();
    const slug = target ? target.slug : slugToDeploy();
    const errs: { name?: string; repo?: string; branch?: string } = {};
    if (!target && (!slug || slug.length < 3)) errs.name = "Use at least 3 letters, digits or dashes.";
    const chosen = selected();
    if (fromRepository()) {
      if (!chosen) errs.repo = "Choose the repository to deploy.";
      else if (!isValidBranchName(branch().trim() || chosen.default_branch)) {
        errs.branch =
          "That isn't a valid branch name. Use letters, digits, dots, dashes, underscores and slashes, with no “..” or “//”, and no leading “-” or “/”.";
      }
    } else if (m === "github" && !isGithubRepoUrl(repo())) {
      errs.repo = "Paste a public repo URL like https://github.com/owner/repo.";
    }
    setErrors(errs);
    // What was picked is checked again (a refusal from the last try may be fixed now; an oversized pick never is).
    if (m === "upload") {
      const planned = planProblem(plan(), truncated(), ["Nothing chosen yet", "Choose files, a folder or a .zip to deploy."]);
      if (planned) {
        setProblem(planned);
        return;
      }
    }
    setProblem(null);
    if (Object.keys(errs).length) return;

    setBusy(true);
    let app: AppSummary | null = null;
    try {
      let source: DeploySource | null;
      if (fromRepository() && chosen) {
        // Creates the app and links it to the repository, which deploys the branch's head (and every push after it).
        const retry = unlinked()?.slug === slug ? unlinked() : null;
        const result = await store.createFromGithub(slug, chosen, branch().trim() || chosen.default_branch, retry, (step) =>
          setProgress({ step }),
        );
        if (result.ok) {
          app = result.app;
        } else if (result.app) {
          // The app stays (it may have been one the person already had, so it is never deleted), and a retry reuses it.
          setUnlinked(result.app);
          const { field } = result.problem;
          const created = `The app ${slug} was created without a repository`;
          if (field === "branch") {
            // The Branch field shows what is wrong; an app created but not linked says so beside it.
            setErrors({ branch: `${result.problem.title}. ${result.problem.fix}` });
            setProblem(
              result.state === "unlinked"
                ? { title: created, fix: "Fix the branch above and try again, or link it later from its Settings tab." }
                : null,
            );
          } else {
            setProblem({
              ...result.problem,
              field: undefined,
              fix:
                result.state === "unlinked"
                  ? `${result.problem.fix} ${created}: try again, or link it later from its Settings tab.`
                  : result.problem.fix,
            });
          }
        } else {
          showProblem(result.problem, m);
        }
        source = null;
      } else if (m === "github") {
        source = { kind: "github", repoUrl: repo().trim() };
      } else if (m === "starter") {
        source = {
          kind: "files",
          files: starter() === "static" ? { "index.html": SAMPLE_PROTOTYPE_HTML } : { "server.ts": SAMPLE_FULLSTACK_SQLITE_SERVER },
        };
      } else {
        source = await readUpload(plan());
      }
      if (source) {
        const onStep = (step: DeployStep) => setProgress({ step });
        const result = target ? await store.deployTo(target, source, onStep) : await store.deploy(slug, source, onStep);
        if (result.ok) app = result.app;
        else showProblem(result.problem, m);
      }
    } catch (err) {
      showProblem(isProblem(err) ? err : localProblem("Couldn't deploy", err instanceof Error ? err.message : String(err)), m);
    } finally {
      setBusy(false);
      setProgress(null);
    }
    if (app) {
      props.onOpenChange(false);
      reset();
      // A new version deployed from the app's own page stays there (on the tab it was on).
      if (window.location.pathname !== `/apps/${app.id}`) navigate(`/apps/${app.id}`);
    }
  };

  /**
   * A problem with one field shows on that field; any other in the box under the tabs. `field: "files"` marks a problem
   * with the picked files, which only an upload sends: a GitHub or Starter deploy refused for its files (a secret, a bad
   * manifest, too many files) is about what that deploy sent, so it loses the mark and shows on its own tab.
   */
  const showProblem = (problem: DeployProblem, sent: Method) => {
    const { field, ...rest } = problem;
    const p: DeployProblem = field === "files" && sent !== "upload" ? rest : problem;
    if (p.field === "name" || p.field === "repo" || p.field === "branch") {
      setErrors({ [p.field]: `${p.title}. ${p.fix}` });
      setProblem(null);
    } else {
      setProblem(p);
    }
  };

  /** Closing, by Cancel or the dialog's own close: starts the next opening afresh. Not while a deploy is running. */
  const setOpen = (open: boolean) => {
    if (busy()) return;
    if (!open) reset();
    props.onOpenChange(open);
  };

  return (
    <Modal
      returnFocusTo={props.returnFocusTo}
      open={props.open}
      onOpenChange={setOpen}
      size="lg"
      title={updating() ? `New version of ${updating()!.slug}` : "New app"}
      description={
        updating()
          ? "Pick the updated folder, .zip or .html file. The current version stays live until the new one is ready, and the app's address, sharing, settings and data stay as they are."
          : "Apps start private: only you can open them until you share them."
      }
    >
      {/* The whole dialog takes a drop (not only the box), so a near miss doesn't open the file in the browser. */}
      <form
        id="new-app-form"
        class="newapp"
        onSubmit={submit}
        novalidate
        onDragOver={(e) => {
          if (!dragHasFiles(e.dataTransfer ?? null)) return;
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(e) => {
          if (dragHasFiles(e.dataTransfer ?? null)) onDrop(e);
        }}
      >
        <Tabs value={method()} onChange={(v) => setMethod(v as Method)} class="ui-tabs">
          {/* Scrolls sideways on narrow screens rather than widening the dialog. */}
          <div class="ui-tabs-scroll" hidden={!!updating()}>
            <Tabs.List class="ui-tabs-list" aria-label="How to deploy">
              <Tabs.Trigger value="upload" class="ui-tab">
                <Upload size={15} aria-hidden="true" /> Upload
              </Tabs.Trigger>
              <Tabs.Trigger value="github" class="ui-tab">
                <GitBranch size={15} aria-hidden="true" /> GitHub
              </Tabs.Trigger>
              <Tabs.Trigger value="starter" class="ui-tab">
                <FileCode size={15} aria-hidden="true" /> Starter
              </Tabs.Trigger>
              <Tabs.Trigger value="cli" class="ui-tab">
                <Terminal size={15} aria-hidden="true" /> CLI &amp; agents
              </Tabs.Trigger>
              <Tabs.Indicator class="ui-tabs-indicator" />
            </Tabs.List>
          </div>

          <Tabs.Content value="upload" class="ui-tab-panel">
            <div class={`newapp-drop ${dragging() ? "dragging" : ""} ${problem()?.field === "files" ? "invalid" : ""}`}>
              <FolderUp size={28} aria-hidden="true" class="newapp-drop-icon" />
              <p class="newapp-drop-title">Drop a folder, a .zip or an .html file</p>
              <p class="ui-help">or pick one:</p>
              <div class="ui-row">
                <label class="ui-btn ui-btn-secondary ui-btn-sm ui-file-btn">
                  Choose files
                  <input
                    type="file"
                    class="ui-file-input"
                    multiple
                    accept=".zip,.html,.htm,.css,.js,.ts,.toml,.json,.py,.go,.txt,.md,.svg,.png,.jpg,.ico"
                    onChange={(e) => pick(e.currentTarget.files)}
                  />
                </label>
                <label class="ui-btn ui-btn-secondary ui-btn-sm ui-file-btn">
                  Choose folder
                  <input
                    type="file"
                    class="ui-file-input"
                    {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
                    onChange={(e) => pick(e.currentTarget.files)}
                  />
                </label>
              </div>
              <p class="newapp-selection" role="status">
                {selectionSummary()}
              </p>
            </div>
          </Tabs.Content>

          <Tabs.Content value="github" class="ui-tab-panel newapp-github">
            <Show when={github() !== undefined} fallback={<Spinner label="Checking your GitHub connection" />}>
              <Switch>
                <Match when={fromRepository()}>
                  {/* Enter in the search or on a radio must not submit the form: it would create an app. */}
                  <fieldset
                    class="newapp-repos"
                    aria-describedby={errors().repo ? "newapp-repo-error" : undefined}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.preventDefault();
                    }}
                  >
                    <legend class="ui-label">Repository</legend>
                    <Field
                      label="Search your repositories"
                      placeholder="owner/name"
                      value={repoQuery()}
                      onChange={setRepoQuery}
                      ref={(el) => (searchInput = el)}
                      mono
                    />
                    <Show
                      when={(github()?.repositories.length ?? 0) > 0}
                      fallback={
                        <p class="ui-help">
                          No repositories yet: <a href={github()?.install_url}>install the Easier app</a> on your account or
                          organization, then come back.
                        </p>
                      }
                    >
                      <div class="newapp-repolist">
                        <For each={repositories().shown}>
                          {(r) => (
                            <label class={`ui-choice newapp-repo ${selected()?.id === r.id ? "selected" : ""}`}>
                              <input
                                type="radio"
                                name="repository"
                                value={r.id}
                                checked={selected()?.id === r.id}
                                onChange={() => chooseRepository(r)}
                                class="ui-sr-only"
                              />
                              <span class="newapp-repo-main">
                                <code>{r.full_name}</code>
                                <Show when={r.private}>
                                  <Badge tone="muted">Private</Badge>
                                </Show>
                              </span>
                            </label>
                          )}
                        </For>
                      </div>
                      <p class="ui-help" role="status">
                        {repositories().total === 0
                          ? `No repository matches “${repoQuery().trim()}”.`
                          : repositories().total > REPO_LIST_LIMIT
                            ? `Showing ${REPO_LIST_LIMIT} of ${repositories().total}: search to narrow the list.`
                            : `${repositories().total} ${repositories().total === 1 ? "repository" : "repositories"}.`}
                      </p>
                    </Show>
                    <Show when={errors().repo}>
                      <p id="newapp-repo-error" class="ui-error" role="alert">
                        {errors().repo}
                      </p>
                    </Show>
                  </fieldset>
                  <Show when={selected()}>
                    {(repo) => (
                      <Field
                        label="Branch"
                        placeholder={repo().default_branch}
                        value={branch()}
                        onChange={setBranch}
                        error={errors().branch}
                        description={`Pushes to this branch deploy the app, and pull requests get a preview. We deploy ${repo().full_name} now.`}
                        mono
                      />
                    )}
                  </Show>
                  <p class="ui-help">
                    Not in the list?{" "}
                    <button type="button" class="newapp-textbtn" onClick={() => showAddress(true)}>
                      Deploy a public repository by its address once
                    </button>
                    .
                  </p>
                </Match>
                <Match when={github() && !connected()}>
                  <Show when={github()?.connect_url}>
                    <div class="newapp-connect">
                      <p>
                        <strong>Connect GitHub</strong> to create the app from one of your repositories, private ones
                        included. Pushes then deploy it, and pull requests get a preview link.
                      </p>
                      <p class="ui-help">You'll come back to Settings, where each repository has a Create app button.</p>
                      {/* Submits the form below (a form can't nest in this one): it posts to the API like Settings does. */}
                      <Button type="submit" form="github-connect" variant="primary">
                        Connect GitHub
                      </Button>
                    </div>
                    <h3 class="newapp-or">Or deploy a public repository once</h3>
                  </Show>
                  <Field
                    label="Public GitHub repository"
                    placeholder="https://github.com/owner/repo"
                    value={repo()}
                    onChange={(v) => {
                      setRepo(v);
                      suggest(slugFromRepoUrl(v));
                    }}
                    error={errors().repo}
                    description="We clone the default branch once and detect the runtime. It doesn't deploy again when you push."
                    ref={(el) => (addressInput = el)}
                    mono
                  />
                </Match>
                <Match when={true}>
                  <Field
                    label="Public GitHub repository"
                    placeholder="https://github.com/owner/repo"
                    value={repo()}
                    onChange={(v) => {
                      setRepo(v);
                      suggest(slugFromRepoUrl(v));
                    }}
                    error={errors().repo}
                    ref={(el) => (addressInput = el)}
                    description={
                      github() === null
                        ? "We clone the default branch once and detect the runtime. It doesn't deploy again when you push. For a private repository, use the CLI."
                        : "We clone the default branch once and detect the runtime. It doesn't deploy again when you push."
                    }
                    mono
                  />
                  <Show when={connected()}>
                    <p class="ui-help">
                      <button type="button" class="newapp-textbtn" onClick={() => showAddress(false)}>
                        Choose from your repositories instead
                      </button>
                    </p>
                  </Show>
                </Match>
              </Switch>
              <p class="ui-help newapp-build-note">
                <Show
                  when={github()?.static_builds}
                  fallback={
                    <>
                      A repository whose <code>package.json</code> has a <code>build</code> script can't deploy here yet,
                      even with a <code>dist/</code> folder committed. Deploy the built output with Upload, or link a
                      branch whose root holds the files to serve and has no <code>build</code> script.
                    </>
                  }
                >
                  A repository whose <code>package.json</code> has a <code>build</code> script is built on Easier first,
                  in an isolated build that takes a minute or two and uses your plan's build minutes. What's served is
                  the first of <code>dist</code>, <code>build</code>, <code>out</code>, <code>.output/public</code> and{" "}
                  <code>public</code> that has an <code>index.html</code> (or the folder <code>[static] output</code> in{" "}
                  <code>easier.toml</code> names). The build doesn't see your app's environment variables. A repository
                  without a <code>build</code> script, or whose <code>easier.toml</code> says <code>build = false</code>,
                  is served as it is.
                </Show>
              </p>
            </Show>
          </Tabs.Content>

          <Tabs.Content value="starter" class="ui-tab-panel">
            <fieldset class="newapp-starters">
              <legend class="ui-label">Pick a starter</legend>
              <label class={`ui-choice ${starter() === "static" ? "selected" : ""}`}>
                <input type="radio" name="starter" value="static" checked={starter() === "static"} onChange={() => setStarter("static")} class="ui-sr-only" />
                <FileCode size={20} aria-hidden="true" />
                <span>
                  <strong>Static page</strong>
                  <span class="ui-help">One HTML file that greets the signed-in user.</span>
                </span>
              </label>
              <label class={`ui-choice ${starter() === "sqlite" ? "selected" : ""}`}>
                <input type="radio" name="starter" value="sqlite" checked={starter() === "sqlite"} onChange={() => setStarter("sqlite")} class="ui-sr-only" />
                <Database size={20} aria-hidden="true" />
                <span>
                  <strong>Server + SQLite</strong>
                  <span class="ui-help">A small Bun server with a persistent notes table.</span>
                </span>
              </label>
            </fieldset>
          </Tabs.Content>

          <Tabs.Content value="cli" class="ui-tab-panel newapp-cli">
            <p class="ui-help">From any project folder, in your terminal or your AI agent's:</p>
            <CodeLine code="curl -fsSL https://easier.sh/install.sh | sh" what="install command" />
            <CodeLine code="easier deploy" what="deploy command" />
            <p class="ui-help">
              Agents connect over MCP with an agent token from <strong>Settings</strong>. They can deploy,
              but sharing changes wait for your approval.
            </p>
          </Tabs.Content>
        </Tabs>

        {/* A problem with the picked files belongs to the Upload tab: other tabs don't deploy them (showProblem). */}
        <Show when={method() !== "cli" && (method() === "upload" || problem()?.field !== "files") && problem()}>
          {(p) => (
            <ProblemBox
              problem={p()}
              onLeave={(href) => {
                // Like after a deploy: the dialog (mounted across pages) closes first, then the page changes.
                setOpen(false);
                navigate(href);
              }}
            />
          )}
        </Show>

        <Show when={method() !== "cli"}>
          <div class="newapp-foot">
            <Show when={!updating()}>
              <Field
                class="newapp-name"
                label="App name"
                placeholder={method() === "starter" ? (starter() === "static" ? "team-kpi-pulse" : "standup-notes") : "my-app"}
                value={name()}
                onChange={(v) => {
                  setName(v);
                  setNameTouched(true);
                }}
                error={errors().name}
                description={
                  fromRepository()
                    ? "Lowercase letters, digits and dashes; it becomes part of the app's address. Use a name you haven't used for another app."
                    : "Lowercase letters, digits and dashes; it becomes part of the app's address. Reusing one of your app names deploys a new release to it."
                }
                mono
              />
            </Show>
            <Show when={existing()}>
              {(app) => (
                <Callout tone="info" role="status" title={`This updates ${app().slug}`}>
                  <p>
                    {app().owner_email.toLowerCase() === store.user().email.toLowerCase()
                      ? `You already have an app called ${app().slug}.`
                      : `${app().slug} is ${app().owner_email}'s app, and you can edit it.`}{" "}
                    Deploying puts these files live in its place, at the same address, with the same sharing and data.
                    You can roll back from its Releases tab. For a separate app, pick another name.
                  </p>
                </Callout>
              )}
            </Show>
            <Show when={progress()}>
              {(p) => (
                <div class="newapp-progress">
                  {/* Two elements: an indeterminate bar has no value at all (setting `max` to nothing throws). */}
                  <Show
                    when={(() => { const v = p(); return v.step === "reading" ? v : null; })()}
                    fallback={<progress class="ui-progress" aria-label="Deploy progress" />}
                  >
                    {(r) => (
                      <progress
                        class="ui-progress"
                        aria-label="Deploy progress"
                        max={Math.max(r().total, 1)}
                        value={r().done}
                      />
                    )}
                  </Show>
                  <p class="ui-help" role="status">
                    {progressText(p(), method())}
                  </p>
                </div>
              )}
            </Show>
            <div class="ui-row ui-row-end">
              <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy()}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={busy() || reading() || (method() === "github" && github() === undefined)}>
                <Switch fallback="Deploy">
                  <Match when={busy() && fromRepository()}>Creating…</Match>
                  <Match when={busy()}>Deploying…</Match>
                  <Match when={fromRepository()}>Create and deploy</Match>
                  <Match when={updating() || existing()}>Deploy new version</Match>
                </Switch>
              </Button>
            </div>
          </div>
        </Show>
      </form>
      {/* "Connect GitHub" (the GitHub tab's button submits it): a top-level post to the API, which redirects to GitHub. */}
      <Show when={github()?.enabled && !connected() && github()?.connect_url}>
        {(action) => <form id="github-connect" method="post" action={action()} />}
      </Show>
    </Modal>
  );
}

function isProblem(value: unknown): value is DeployProblem {
  return !!value && typeof value === "object" && typeof (value as DeployProblem).title === "string" && typeof (value as DeployProblem).fix === "string";
}

/** What went wrong, what to do about it, and the specifics (a file with a secret, a build's last lines). */
function ProblemBox(props: { readonly problem: DeployProblem; readonly onLeave: (href: string) => void }) {
  return (
    <div class="newapp-problem" role="alert">
      <p class="newapp-problem-title">{props.problem.title}</p>
      <p class="newapp-problem-fix">{props.problem.fix}</p>
      <Show when={props.problem.details?.length}>
        <ul class="newapp-problem-details">
          <For each={props.problem.details}>{(d) => <li>{d}</li>}</For>
        </ul>
      </Show>
      <Show when={props.problem.upgrade ?? props.problem.action}>
        {(u) => (
          <p class="newapp-problem-fix">
            {/* The dialog stays mounted across pages: it closes before the page changes (not left behind a modal). */}
            <a
              href={u().href}
              onClick={(e) => {
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                props.onLeave(u().href);
              }}
            >
              {u().label}
            </a>
          </p>
        )}
      </Show>
    </div>
  );
}
