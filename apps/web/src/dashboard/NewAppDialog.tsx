import { Tabs } from "@kobalte/core/tabs";
import { useNavigate } from "@solidjs/router";
import Database from "lucide-solid/icons/database";
import FileCode from "lucide-solid/icons/file-code";
import FolderUp from "lucide-solid/icons/folder-up";
import GitBranch from "lucide-solid/icons/git-branch";
import Terminal from "lucide-solid/icons/terminal";
import Upload from "lucide-solid/icons/upload";
import { createSignal, Match, Show, Switch } from "solid-js";
import { SAMPLE_FULLSTACK_SQLITE_SERVER, SAMPLE_PROTOTYPE_HTML } from "../apps.ts";
import {
  deployBodyBytes,
  encodeFile,
  planUpload,
  UPLOAD_LIMITS,
  uploadBudgetError,
  type DeployFiles,
  type UploadPlan,
} from "../files.ts";
import { isGithubRepoUrl, slugFromRepoUrl, slugify } from "./model.ts";
import { type DeploySource, useStore } from "./store.ts";
import { Button, CodeLine, Field, Modal } from "./ui.tsx";

type Picked = File & { readonly relativePath?: string };
type Method = "upload" | "github" | "starter" | "cli";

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
  const [errors, setErrors] = createSignal<{ name?: string; repo?: string; files?: string }>({});

  const reset = () => {
    setName("");
    setNameTouched(false);
    setPlan({ kind: "empty" });
    setRepo("");
    setErrors({});
    setBusy(false);
  };

  const suggest = (suggestion: string) => {
    if (!nameTouched() && suggestion) setName(slugify(suggestion));
  };

  const pick = (list: FileList | null) => {
    const next = planUpload(pickedFrom(list));
    setPlan(next);
    setErrors((e) => ({
      ...e,
      files: next.kind === "empty" ? "Nothing to deploy in that selection." : (uploadBudgetError(next) ?? undefined),
    }));
    if (next.kind !== "empty") suggest(next.suggestedName);
  };

  /** Reads the picked files into a deploy source; throws a message for the user when that fails. */
  const readUpload = async (p: UploadPlan<Picked>): Promise<DeploySource | null> => {
    // Limits first, so an oversized pick is never read into memory.
    const tooBig = uploadBudgetError(p);
    if (tooBig) throw new Error(tooBig);
    if (p.kind === "empty") return null;
    let source: DeploySource;
    try {
      if (p.kind === "zip") {
        source = { kind: "zip", zip: await p.file.arrayBuffer() };
      } else {
        const files: DeployFiles = {};
        for (const [path, file] of p.files) files[path] = await encodeFile(file);
        source = { kind: "files", files };
      }
    } catch (err) {
      const detail = err instanceof Error && err.message ? ` (${err.message})` : "";
      throw new Error(`Couldn't read the files you picked${detail}. Pick them again and retry.`);
    }
    if (source.kind === "files" && deployBodyBytes(source.files) > UPLOAD_LIMITS.deployBodyBytes) {
      throw new Error("Those files are too large to upload from the browser. Upload a .zip or deploy with the CLI instead.");
    }
    return source;
  };

  const selectionSummary = () => {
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
    if (m === "cli") return;
    const slug = slugify(name() || (m === "starter" ? (starter() === "static" ? "team-kpi-pulse" : "standup-notes") : ""));
    const errs: { name?: string; repo?: string; files?: string } = {};
    if (!slug || slug.length < 3) errs.name = "Use at least 3 letters, digits or dashes.";
    if (m === "github" && !isGithubRepoUrl(repo())) errs.repo = "Paste a public repo URL like https://github.com/owner/repo.";
    if (m === "upload" && plan().kind === "empty") errs.files = "Choose files, a folder or a .zip to deploy.";
    setErrors(errs);
    if (Object.keys(errs).length) return;

    setBusy(true);
    let app: Awaited<ReturnType<typeof store.deploy>> = null;
    try {
      let source: DeploySource | null;
      if (m === "github") {
        source = { kind: "github", repoUrl: repo().trim() };
      } else if (m === "starter") {
        source = {
          kind: "files",
          files: starter() === "static" ? { "index.html": SAMPLE_PROTOTYPE_HTML } : { "server.ts": SAMPLE_FULLSTACK_SQLITE_SERVER },
        };
      } else {
        source = await readUpload(plan());
      }
      if (source) app = await store.deploy(slug, source);
    } catch (err) {
      setErrors({ files: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
    if (app) {
      props.onOpenChange(false);
      reset();
      navigate(`/apps/${app.id}`);
    }
  };

  return (
    <Modal
      returnFocusTo={props.returnFocusTo}
      open={props.open}
      onOpenChange={(open) => {
        if (!open && !busy()) reset();
        if (!busy()) props.onOpenChange(open);
      }}
      size="lg"
      title="New app"
      description="Apps start private: only you can open them until you share them."
    >
      <form id="new-app-form" class="newapp" onSubmit={submit} novalidate>
        <Tabs value={method()} onChange={(v) => setMethod(v as Method)} class="ui-tabs">
          {/* Scrolls sideways on narrow screens rather than widening the dialog. */}
          <div class="ui-tabs-scroll">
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
            <div
              class={`newapp-drop ${dragging() ? "dragging" : ""} ${errors().files ? "invalid" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                pick(e.dataTransfer?.files ?? null);
              }}
            >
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
              <Show when={errors().files}>
                <p class="ui-error" role="alert">
                  {errors().files}
                </p>
              </Show>
            </div>
          </Tabs.Content>

          <Tabs.Content value="github" class="ui-tab-panel">
            <Field
              label="Public GitHub repository"
              placeholder="https://github.com/owner/repo"
              value={repo()}
              onChange={(v) => {
                setRepo(v);
                suggest(slugFromRepoUrl(v));
              }}
              error={errors().repo}
              description="We clone the default branch and detect the runtime. Private repos: deploy with the CLI."
              mono
            />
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
              Agents connect over MCP with an agent token from <strong>Tokens &amp; sessions</strong>. They can deploy,
              but sharing changes wait for your approval.
            </p>
          </Tabs.Content>
        </Tabs>

        <Show when={method() !== "cli"}>
          <div class="newapp-foot">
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
              description="Lowercase letters, digits and dashes; it becomes part of the app's address. Reusing one of your app names deploys a new release to it."
              mono
            />
            <div class="ui-row ui-row-end">
              <Button variant="ghost" onClick={() => props.onOpenChange(false)} disabled={busy()}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={busy()}>
                <Switch fallback="Deploy">
                  <Match when={busy()}>Deploying…</Match>
                </Switch>
              </Button>
            </div>
          </div>
        </Show>
      </form>
    </Modal>
  );
}
