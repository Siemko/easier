# Templates and the first-run checklist

A new user should have something live and shared in their first minute (issue #14). Two things get them there:
starter **templates** (small working apps, one click or one command from a live private copy) and the dashboard's
**first-run checklist** (deploy → share → someone else opens it). Neither adds tracking: the activation funnel
already measures the path (see [Reading the 60-second goal](#reading-the-60-second-goal)).

## The templates

| Id | Name | Runtime | Live after |
| --- | --- | --- | --- |
| `prototype` | Prototype page | static (`index.html`) | the deploy request (seconds) |
| `csv-dashboard` | Dashboard from a CSV | static (`index.html`, `data.csv`) | the deploy request (seconds) |
| `form-sqlite` | Form → SQLite | Bun server with SQLite (`server.ts`) | its build and first start (minutes) |
| `webhook-logger` | Webhook logger | Bun server with SQLite, a signed webhook path (`easier.toml`, `.env.schema`) | its build and first start (minutes) |

The SQLite ones run on the container runtime (`$EASIER_DB_PATH` on EFS; [SQLite apps on ECS](containers.md)). The
webhook logger's `/hooks/incoming` is reachable without signing in only with a valid `X-Hub-Signature-256` (HMAC of
the body with the app's `WEBHOOK_SECRET`, checked by the IAP before the app wakes); until the owner sets the secret,
the IAP refuses those posts, and the app's "Send a test event" button (behind sign-in) works anyway. The logger
keeps every delivery it gets, the latest 500: a service's retries and replays of the same event each show up as their
own entry (nothing is deduplicated, and the IAP's signature check doesn't stop a replayed signed request).

**Who sees the form's answers.** Everyone the app is shared with (or anyone, if it's public) can send the form; only
the app's owner and editors (the `X-Easier-User-Role` the IAP sends) see the answers table and download
`/answers.csv`. Someone who sends an answer sees a thank-you and, when signed in, their own answer. Answers carry the
sender's email (`X-Easier-User-Email`), or `anonymous` on a public app for a visitor who isn't signed in. The form
fails closed: a request can arrive without identity headers, and one that does (or whose `X-Easier-App-Id` isn't the
app's own `EASIER_APP_ID`) is an anonymous visitor: it can send the form, saved as `anonymous`, but gets no answers
table and a 403 on the CSV. Local owner mode (`local@example.com`, sees everything) needs an explicit
`EASIER_LOCAL_DEV=1` (`EASIER_LOCAL_DEV=1 bun server.ts`) and is off whenever `EASIER_APP_ID` or `EASIER_DB_PATH` is
set, which every Easier runtime (Lambda, container, the local IAP's runtime) does, so the flag does nothing behind
Easier. Both server templates refuse cross-site posts (a
`Sec-Fetch-Site` other than `same-origin`/`none`, or an `Origin` that isn't the app's own host) to the form and to
"Send a test event". The form keeps at most 10,000 answers (then it says it's full; `MAX_ANSWERS` in `server.ts`),
takes at most 32 KB per post, prefixes CSV cells starting with `=`, `+`, `-`, `@`, a tab or a CR with `'` (so a
spreadsheet doesn't run them as formulas), and streams the CSV 500 rows at a time.

**Streamlit is not a template yet**, but a Streamlit app deploys. The control plane puts a Python release on the
container tier (Streamlit needs WebSockets, which only that tier serves) when it lists `streamlit` or `gradio` as a
dependency in `requirements.txt` or `pyproject.toml`, or a top-level `.py` file imports one (`releaseNeedsWebSockets`;
see [containers.md](containers.md)), and refuses it with 422 `websocket_runtime_unavailable` where containers aren't
enabled for the owner (`RuntimeSupport.websockets`). An app already on containers is never moved back to Lambda by a
server release: that deploy is refused (422 `container_runtime_unavailable`) if containers are no longer available
for it. The Python image's launcher (`runtime-shim start-python`, [Server apps on AWS Lambda](lambda.md#how-python-apps-start))
runs it with `streamlit run <file> --server.port $PORT --server.address 0.0.0.0 --server.headless true`.

## Where they live and who uses them

- **`packages/templates`** (`@easier/templates`): each template's files under `files/<id>/` (ordinary files: open the
  HTML, or `bun server.ts`, and `EASIER_LOCAL_DEV=1 bun server.ts` to be the form's owner; local data goes to
  `.easier-dev/`, which every deploy path leaves out), its metadata in `src/index.ts`, and `src/files.generated.ts`, the files as one module (`bun run generate`).
- **Control plane** (`apps/control-plane/src/routes/templates.ts`), all signed in:
  - `GET /v1/templates`: the list, each with `available` and `unavailable_reason` for the caller (below).
  - `GET /v1/templates/:id`: one template with its files' contents.
  - `POST /v1/templates/:id/deploy` (`{ "name"?: string }`): creates a **new** private app and deploys the template
    to it through the usual deploy pipeline (secret scan, phishing scan, quotas). Without `name` the app is
    `<template slug>-<4 hex>` (retried on a clash); a taken `name` is refused (409 `app_slug_taken`), never deployed
    over. The deploy's quotas (`deploys_per_day`, storage, build minutes) are checked with `active_apps` before the
    app is created, under the owner's account lock (`createOrGet`'s `admit`, as PR previews do), so a quota refusal
    creates nothing. A deploy refused after the app exists (the secret or phishing scan, or a quota a concurrent
    deploy used up) deletes the app again: an `app.deleted` audit event by the caller (`human`, or `agent` for an
    agent token) follows the `app.created` one. 201, or 202 with `build` for server templates.
  - `GET /v1/me/first-run`: for the checklist, the user's sign-up time and when they first reached each milestone,
    as the [funnel](funnel.md#definitions) defines it, over every app they own (deleted ones included):
    `first_deploy_at` (a release first went live), `first_share_at` (the first `app.share.updated` that widened
    access) and `first_viewer_visit` (`app_first_visits`).
- **Dashboard**: the Templates page (`/templates`, `TemplatesPage.tsx`) and the gallery (`TemplateGallery.tsx`), and
  the checklist on My apps (`FirstRunChecklist.tsx`, logic in `first-run.ts`).
- **CLI**: `easier init [template] [dir] [--name <slug>] [--deploy]` writes a template from the CLI's own bundled copy
  (works signed out) with `name = "<slug>-xxxx"` in `easier.toml`, which `easier deploy` uses as the app's name.
  `deploy` prints the app it deploys to first; when only `easier.toml` names it and that app already exists (a
  copied folder, a cloned repo), it refuses unless given `--name <app>` or `--yes`, so a copy never replaces someone's
  live app by accident. The exception is the folder that deployed that app: after each deploy (and when a deploy
  creates the app) the CLI records it in its own config dir, `apps.json` next to `credentials.json`
  (`$EASIER_CONFIG_DIR`, else `~/.config/easier` if it exists, else `$XDG_CONFIG_HOME/easier`; written atomically,
  0600; no token), keyed by the folder's real path and the API's origin. A later deploy whose easier.toml name resolves
  to that same app id, from the same folder, on the same API origin goes ahead without asking. Nothing is written to
  or read from the folder, so a repository can't ship a record (or a `.easier` symlink) that skips the check, and a
  clone, a copy (another real path) or another API is refused as above.
- **MCP server**: `list_templates` (and one template's files) and `deploy_template` (the deploy endpoint).

### Who can deploy which

A template is `available` when the deploy pipeline would accept it for the caller (`DeployPipeline.runtimeSupport`,
`deploy.ts`, the same rules `publish` refuses with): static ones always; server ones where the dynamic runtime is on
for the owner (with `DynamicRuntime=lambda`: on `DynamicRuntimeAllowlist`); SQLite ones also need `ContainerRuntime=ecs`
and the owner on `ContainerRuntimeAllowlist`. The gallery shows the others greyed out with the reason, and the deploy
endpoint refuses them (422 `template_unavailable`) before creating anything.

## Adding or changing a template

1. Add or edit files under `packages/templates/files/<id>/`, and for a new one its entry in `INFO`
   (`packages/templates/src/index.ts`; `TemplateId` too).
2. `cd packages/templates && bun run generate`, then `bun test` there and in `apps/control-plane`
   (`routes/templates.test.ts` deploys every template through the real pipeline: scans, manifest, live).
3. Keep templates text only; static ones need an `index.html` and no server entrypoint (`server.ts`, `index.js`, …);
   SQLite ones keep their data at `$EASIER_DB_PATH`. No secrets, no password fields (the phishing scan weighs them).

The dashboard and MCP see a change once the control plane is deployed; the CLI's copy changes with the next CLI
release ([Releasing the CLI and MCP server](releasing-cli-and-mcp.md)).

## The first-run checklist

On My apps, above the list: **1. Deploy an app** (the gallery inline), **2. Share it** (opens the app's Share
dialog), **3. Have someone open it** (copy link; done once someone other than the owner opens one of their apps:
the IAPs report visits every minute, and the dashboard checks every 20 seconds while it's the current step, so it
can take a minute or two; IAPs report only on ECS, so locally step 3 never completes). "Done" means what the funnel
counts, the first time it happened: a release went live; a sharing change widened access (org or public visibility,
or a grant to someone besides the owner); a first viewer visit. A step stays done when the app is later unshared or
deleted. The app list also ticks deploy and share right away, before the milestones are fetched again.

It shows to users with no apps of their own, and to accounts younger than 14 days until all three steps are done or
they dismiss it (remembered per browser in `localStorage`; a private window shows it again).

## Reading the 60-second goal

The acceptance target is under 60 s from sign-in to a first shared URL with a template. The
[activation funnel](funnel.md) already measures it: **sign-up → URL** (first shared URL minus account creation, p50
and p90) in the week-by-week and cohort views, and the `dashboard` channel for gallery deploys. Sign-up is the
account's first sign-in, so the time to open the magic link isn't counted; the clock runs through choosing a
template, deploying and sharing.

Only static templates can meet it (server ones build for minutes). Compare cohorts that signed up after this
shipped with earlier ones of the same age. To look at template users alone, without new tracking, take the
operator drill-down (`GET /v1/ops/funnel?weeks=4&drilldown=1`, or `scripts/ops/funnel.ts --drilldown --json`) and
keep the users whose first deployed app has a template's generated name (Postgres; a name someone typed in that shape
counts too, which is rare):

```sql
SELECT u.email, first.slug, first.activated_at
FROM users u
JOIN LATERAL (
  SELECT a.slug, r.activated_at FROM releases r JOIN apps a ON a.id = r.app_id
  WHERE a.owner_user_id = u.id AND r.activated_at IS NOT NULL
  ORDER BY r.activated_at LIMIT 1
) first ON true
WHERE first.slug ~ '^(prototype|csv-dashboard|form|webhooks)-[0-9a-f]{4}$';
```

For those rows, `firstSharedUrlAt − signedUpAt` is their time to a shared URL; the goal is a median under 60 s.
