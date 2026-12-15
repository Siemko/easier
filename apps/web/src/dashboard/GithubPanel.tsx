/**
 * GitHub deploys (the GitHub App, docs/operations/github-app.md): connecting a GitHub account in Settings, and linking
 * an app to one of its repositories. Shown only when the API has the App configured (`GET /v1/github` → `enabled`).
 *
 * Connecting is a top-level form post to the API (`connect_url`), which sends the browser to GitHub's authorization
 * page and back to Settings with `?github=<outcome>`. Installing the App (or choosing its repositories) happens on
 * GitHub (`install_url`); GitHub then returns through the API, which asks for the authorization again.
 */
import { A, useSearchParams } from "@solidjs/router";
import GitBranch from "lucide-solid/icons/git-branch";
import { createSignal, For, onMount, Show } from "solid-js";
import { apiRequest, describeError } from "../api.ts";
import type { AppSummary } from "../apps.ts";
import { useUi } from "./Dashboard.tsx";
import type { GithubRepository, GithubState } from "./model.ts";
import { useStore } from "./store.ts";
import { Badge, Button, Callout, Card, Field, notify, SelectField, Spinner } from "./ui.tsx";

export type { GithubRepository, GithubState };

interface GithubLink {
  readonly repository_id: number;
  readonly full_name: string;
  readonly branch: string;
  readonly linked_at: string;
}

/** What the API's redirect back to Settings (`?github=<outcome>`) tells the person. */
export const CONNECT_OUTCOMES: Readonly<Record<string, { readonly ok: boolean; readonly title: string; readonly detail?: string }>> = {
  connected: { ok: true, title: "GitHub connected", detail: "Create an app from one of your repositories, or link an existing app from its Settings tab." },
  cancelled: { ok: false, title: "GitHub wasn't connected", detail: "The authorization was cancelled on GitHub." },
  expired: { ok: false, title: "GitHub wasn't connected", detail: "That took too long or was already used. Try again." },
  signin: { ok: false, title: "Sign in first", detail: "Then connect GitHub from Settings." },
  failed: { ok: false, title: "GitHub wasn't connected", detail: "We couldn't verify the authorization with GitHub. Try again." },
  off: { ok: false, title: "GitHub deploys aren't enabled here" },
};

/** `GET /v1/github`, or null when it can't be asked (an API without GitHub deploys answers 404). */
export const loadGithub = async (): Promise<GithubState | null> => {
  try {
    return await apiRequest<GithubState>("/v1/github");
  } catch {
    return null;
  }
};

/** The "Connect GitHub" button: a form posting to the API (it sets its flow cookie and redirects to GitHub). */
function ConnectForm(props: { readonly action: string; readonly label: string; readonly variant?: "primary" | "secondary" }) {
  return (
    <form method="post" action={props.action}>
      <Button type="submit" variant={props.variant ?? "primary"}>
        {props.label}
      </Button>
    </form>
  );
}

/** Settings: the person's GitHub connection and the repositories they can link. */
export function GithubCard() {
  const ui = useUi();
  const [state, setState] = createSignal<GithubState | null>(null);
  const [loaded, setLoaded] = createSignal(false);
  const [params, setParams] = useSearchParams<{ github?: string }>();
  const load = async () => {
    setState((await loadGithub()) ?? state());
    setLoaded(true);
  };
  onMount(() => {
    void load();
    const outcome = params.github ? CONNECT_OUTCOMES[params.github] : undefined;
    if (outcome) (outcome.ok ? notify.ok : notify.err)(outcome.title, outcome.detail);
    if (params.github) setParams({ github: undefined }, { replace: true });
  });
  const disconnect = async () => {
    try {
      await apiRequest("/v1/github", { method: "DELETE" });
      notify.ok("GitHub disconnected", "Apps you linked keep their link; private repositories stop deploying.");
    } catch (err) {
      notify.err("Could not disconnect GitHub", describeError(err));
    }
    await load();
  };

  return (
    <Show when={loaded()} fallback={<Spinner label="Loading GitHub" />}>
      <Show when={state()?.enabled ? state() : null}>
        {(gh) => (
          <Card title={<span class="ui-title-icon"><GitBranch size={18} aria-hidden="true" /> GitHub</span>}>
            <Show
              when={gh().connection}
              fallback={
                <>
                  <p class="ui-muted">
                    Create apps from your GitHub repositories, private ones included: pushes deploy, and pull requests
                    get a preview link.
                  </p>
                  <div class="ui-row">
                    <ConnectForm action={gh().connect_url!} label="Connect GitHub" />
                  </div>
                </>
              }
            >
              {(connection) => (
                <>
                  <p class="ui-muted">
                    Connected as <strong>@{connection().login}</strong>. These are the repositories you can link, as of
                    when you last connected:
                  </p>
                  <Show
                    when={gh().repositories.length > 0}
                    fallback={<p class="ui-muted">None yet: install the Easier app on your account or organization.</p>}
                  >
                    <ul class="ui-list">
                      <For each={gh().repositories}>
                        {(repo) => (
                          <li class="ui-list-row">
                            <span class="ui-list-main">
                              <code>{repo.full_name}</code>
                            </span>
                            <Show when={repo.private}>
                              <Badge tone="muted">Private</Badge>
                            </Show>
                            <Button size="sm" variant="secondary" onClick={(e) => ui.openNewAppFromRepository(repo, e)}>
                              Create app<span class="ui-sr-only"> from {repo.full_name}</span>
                            </Button>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                  <div class="ui-row">
                    <a class="ui-btn ui-btn-primary ui-btn-md" href={gh().install_url}>
                      Install or choose repositories
                    </a>
                    <ConnectForm action={gh().connect_url!} label="Refresh" variant="secondary" />
                    <Button variant="ghost" onClick={() => void disconnect()}>
                      Disconnect
                    </Button>
                  </div>
                </>
              )}
            </Show>
          </Card>
        )}
      </Show>
    </Show>
  );
}

/**
 * An app's Overview: where it deploys from, and while its first deploy from a just-linked repository is still on its
 * way (the link deploys the branch's head in the background), a note that says so instead of an app with nothing in it.
 */
export function GithubDeployNotice(props: { readonly app: AppSummary }) {
  const [link, setLink] = createSignal<GithubLink | null>(null);
  onMount(() => {
    void apiRequest<{ link: GithubLink | null }>(`/v1/apps/${props.app.id}/github`)
      .then((res) => setLink(res.link ?? null))
      .catch(() => undefined);
  });
  return (
    <Show when={link()}>
      {(current) => (
        <Show
          when={props.app.active_release_id}
          fallback={
            <Callout
              tone="info"
              role="status"
              title="Deploying from GitHub"
              actions={
                <A href={`/apps/${props.app.id}?tab=logs`} class="ui-btn ui-btn-secondary ui-btn-sm">
                  Logs
                </A>
              }
            >
              <p>
                Deploying the latest commit of <code>{current().branch}</code> in <code>{current().full_name}</code>.
                The first release appears here within a minute or two. If it doesn't, the logs say why: a repository
                with a <code>build</code> script can't deploy in production yet.
              </p>
            </Callout>
          }
        >
          <p class="ui-muted">
            Deploys from <code>{current().full_name}</code>, branch <code>{current().branch}</code>, on every push.
          </p>
        </Show>
      )}
    </Show>
  );
}

/** An app's Settings tab: the repository and branch it deploys from. */
export function AppGithubCard(props: { readonly app: AppSummary }) {
  const store = useStore();
  const [gh, setGh] = createSignal<GithubState | null>(null);
  const [link, setLink] = createSignal<GithubLink | null>(null);
  const [repoId, setRepoId] = createSignal("");
  const [branch, setBranch] = createSignal("");
  const load = async () => {
    const [state, current] = await Promise.all([
      loadGithub(),
      apiRequest<{ link: GithubLink | null }>(`/v1/apps/${props.app.id}/github`).catch(() => null),
    ]);
    setGh(state);
    setLink(current?.link ?? null);
    const first = state?.repositories[0];
    if (first && !repoId()) {
      setRepoId(String(first.id));
      setBranch(first.default_branch);
    }
  };
  onMount(() => void load());
  const selected = () => gh()?.repositories.find((r) => String(r.id) === repoId());
  const pick = (id: string) => {
    setRepoId(id);
    setBranch(gh()?.repositories.find((r) => String(r.id) === id)?.default_branch ?? "");
  };
  const linkRepo = async (e: SubmitEvent) => {
    e.preventDefault();
    const repo = selected();
    if (!repo) return;
    const ok = await store.run(`Could not link ${repo.full_name}`, async () => {
      await apiRequest(`/v1/apps/${props.app.id}/github`, {
        method: "PUT",
        body: JSON.stringify({ repository_id: repo.id, branch: branch().trim() || repo.default_branch }),
      });
      return `Deploying ${repo.full_name} to ${props.app.slug}`;
    });
    if (ok) await load();
  };
  const unlink = async () => {
    const ok = await store.run("Could not stop deploying from GitHub", async () => {
      await apiRequest(`/v1/apps/${props.app.id}/github`, { method: "DELETE" });
      return `${props.app.slug} no longer deploys from GitHub`;
    });
    if (ok) await load();
  };

  return (
    <Show when={gh()?.enabled}>
      <Card title={<span class="ui-title-icon"><GitBranch size={18} aria-hidden="true" /> Deploy from GitHub</span>}>
        <Show
          when={link()}
          fallback={
            <Show
              when={gh()?.connection && gh()!.repositories.length > 0}
              fallback={
                <p class="ui-muted">
                  <A href="/settings">Connect GitHub in Settings</A> to deploy this app from a repository, private ones
                  included.
                </p>
              }
            >
              <form class="ui-row ui-row-bottom" onSubmit={linkRepo} novalidate>
                <SelectField
                  label="Repository"
                  value={repoId()}
                  onChange={pick}
                  options={gh()!.repositories.map((r) => ({ value: String(r.id), label: r.full_name }))}
                />
                <Field label="Branch" value={branch()} onChange={setBranch} placeholder={selected()?.default_branch} mono />
                <Button type="submit" variant="primary">
                  Link and deploy
                </Button>
              </form>
              <p class="ui-muted">
                Pushes to the branch deploy the app, and pull requests get a preview with a link in a comment. Previews
                follow this app's sharing.
              </p>
            </Show>
          }
        >
          {(current) => (
            <>
              <p>
                Deploys from <code>{current().full_name}</code>, branch <code>{current().branch}</code>. Pull requests
                get previews that follow this app's sharing.
              </p>
              <div class="ui-row">
                <Button variant="secondary" onClick={() => void unlink()}>
                  Stop deploying from GitHub
                </Button>
              </div>
            </>
          )}
        </Show>
      </Card>
    </Show>
  );
}
