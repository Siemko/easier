# GitHub App

Deploy on push and [PR previews](pr-previews.md) come from one GitHub App. People connect their GitHub account in
the dashboard (**Settings → GitHub**), install the App on the accounts or organizations whose repositories they want
(private ones included), and create an app from a repository and branch (below), or link an existing app to one (the
app's **Settings** tab). After that, a push to the branch deploys the pushed commit, and each pull request of the repository gets a preview app with a comment
linking to it. The control plane talks to GitHub with [Octokit](https://github.com/octokit)'s maintained libraries:
`@octokit/auth-app` (the App's RS256 JWT, and installation tokens cached until they expire), `@octokit/oauth-methods`
(the user authorization) and `@octokit/webhooks-methods` (webhook signatures). GitHub deploys are **off until the App is
configured**: without it the dashboard shows no GitHub cards and the webhook answers 503.

**Repositories with a `build` script are built in CodeBuild** (for the owners the rollout allowlist names;
[Static sites with a build script](lambda.md#static-sites-with-a-build-script) has the controls). A git source is built by
default; `build = false` in its `easier.toml` publishes the files as they are instead (uploads, by contrast, are never
built unless they ask). If the repository's `package.json` has a `build`
script (a Vite, Astro or Create React App site), the control plane never runs it itself. It hands the commit's source
to the isolated static builder ([Static sites with a build script](lambda.md#static-sites-with-a-build-script)), which
installs the dependencies and runs the script, and publishes the output folder (`dist`, `build`, `out`,
`.output/public` or `public`: the first with an `index.html`, or the folder `[static] output` in `easier.toml` names) once
the build succeeds, through the same scans and limits as an upload. The build doesn't see the app's environment variables
(`VITE_*` and the like). The deploy answers like a server app's: the app keeps its current release until the build is
done, the dashboard shows "Building #n", and a failed build's log tail is in the app's build status. The build counts
against the owner's `build_minutes_per_month` and `deploys_per_day`. Where no static builder is set up (the
environment's `StaticBuilds` is off, or the owner isn't on its allowlist), the deploy is refused as before and the app's log says `In-process builds are
disabled in production`; then deploy the built output with **Upload** (or the CLI), or link a branch whose root holds
the files to serve and whose `package.json` has no `build` script. A repository with a server entrypoint
(`server.ts`, `app.py`, a Node `package.json` with no `build` script and a server dependency or a `node <file>` start
script, Next.js in server mode, a Python file importing a web framework; see "Which releases are server apps" in
[lambda.md](lambda.md)) is a server app and is built into an image on deploy, from its own `Dockerfile` or a generated
one, never by its `build` script (the generated image doesn't run it; Next.js in server mode is the one exception: its
image runs `npm run build` itself): it is published as it is, not built in this process, so it isn't refused for lack
of in-process builds.

**Creating an app from a repository.** Two entry points run the same flow. In **New app → GitHub**, a connected
person gets a searchable list of the repositories they can link (private ones marked), a branch field that defaults to
the repository's default branch, and an app name suggested from the repository's name. In **Settings → GitHub**, each
listed repository has a **Create app** button that opens that same dialog with the repository chosen. **Create and
deploy** creates the app (private, like every new app), then links it (`PUT /v1/apps/:id/github`), which deploys the
branch's head in the background, and opens the app's page, where the Overview says that the first deploy is on its
way (only while one was queued: later visits without a release say there is nothing deployed yet). The branch is
checked in the dialog before anything is created, with the control plane's own rules (`isValidBranchName`).
If the branch doesn't exist on GitHub or has no commits, the link answers `202` with `queued: 0`: the app is linked but
nothing deploys. The dialog then stays open with the problem on the **Branch** field; correcting the branch and
choosing **Create and deploy** again re-links the same app (a new `PUT` replaces the link) instead of creating another.
If linking fails (no write access on GitHub, GitHub not answering, the repository no longer reachable), the dialog
says why in plain words. The empty app is **kept, never deleted**: creating an app under a name the person already uses
returns that app (`200`, not `201`), so a delete could destroy a real one. For that reason the dialog refuses a name
that is already one of the person's apps before linking anything. A retry under
the same name links the app it just created instead of creating another, after reading the app's current link
(`GET /v1/apps/:id/github`): a link to a different repository is never replaced from the dialog. If the answer to the
link request is lost (a network error), the dialog reads the link too: linked to the chosen repository counts as done;
otherwise it says the outcome is unknown and points to the app's **Settings** tab. **Cancelling the dialog after a
failure leaves that empty app behind** (or the linked one with no release, after `queued: 0`); link it later from its
**Settings** tab or delete it from there. A person who isn't connected sees **Connect GitHub** in the dialog (it returns
to Settings, where the **Create app** buttons are) and, under "Or deploy a public repository once", the public
address field. Where GitHub deploys are off, the tab only has that field.

**Only people link.** Connecting GitHub, listing its repositories, disconnecting it and linking an app to a repository
need a person (a browser session or their CLI). An agent's token gets `403 human_required`. Agents can still see an
app's link (`GET /v1/apps/:id/github`) and remove it (`DELETE /v1/apps/:id/github`).

**The per-repository webhook is retired.** Before this, a webhook added by hand to each repository and signed with
`EASIER_GITHUB_WEBHOOK_SECRET` deployed every app whose `git_repo_url` matched the repository's URL. It was never
enabled in production. The control plane no longer reads that variable (it logs a warning if it is still set), and
apps are matched by the App's installation and GitHub's repository id, never by a URL. The webhook URL stays
`/v1/git/github-webhook`. Deploying once from a public repository URL (the **GitHub** tab of **New app**) still works
and still clones without credentials, but it doesn't set up deploys on push: link the app to set those up.

## Setting it up

1. **Create the App** (GitHub → your organization's **Settings → Developer settings → GitHub Apps → New GitHub App**;
   an organization owns it better than a person):
   - **Name** `Easier` (its URL name, the *slug*, follows from it); **Homepage URL** `https://easier.sh`.
   - **Identifying and authorizing users**: **Callback URL** `https://api.easier.sh/github/callback` (the stack's
     `ApiHostname`). Leave **Expire user authorization tokens** on. Leave **Request user authorization (OAuth) during
     installation** **off**, because the setup URL below does that step. Leave **Enable Device Flow** off.
   - **Post installation**: **Setup URL** `https://api.easier.sh/github/setup`, with **Redirect on update** on, so
     people come back to Easier after installing the App or changing its repositories.
   - **Webhook**: active, **URL** `https://api.easier.sh/v1/git/github-webhook`, **Secret** a new random value
     (`openssl rand -hex 32`).
   - **Repository permissions**: **Contents: Read-only** (source archives), **Pull requests: Read and write** (the
     preview comment), **Metadata: Read-only** (mandatory; also who has access to a repository). Nothing else, and no
     organization or account permissions.
   - **Subscribe to events**: **Push** and **Pull request**. GitHub sends the `installation`,
     `installation_repositories` and `github_app_authorization` events to every App without a subscription. The
     control plane uses those to forget access GitHub took away.
   - **Where can this GitHub App be installed?** **Any account**.
   - After creating it: note the **App ID** and **Client ID** (`Iv…`), **Generate a new client secret**, and
     **Generate a private key** (a `.pem` download). For local development, create a second App whose URLs point at
     `http://localhost:4000` (webhooks then need a tunnel such as `smee.io`).
2. **The secret** (Secrets Manager, in the control plane's account and region), one JSON value. Build it from files so
   the key and secrets never appear on a command line or in shell history:

   ```bash
   python3 -c 'import json,sys; print(json.dumps({"app_id": int(sys.argv[1]), "slug": sys.argv[2],
     "private_key": open(sys.argv[3]).read(), "webhook_secret": open(sys.argv[4]).read().strip(),
     "client_id": sys.argv[5], "client_secret": open(sys.argv[6]).read().strip()}))' \
     123456 easier easier.private-key.pem webhook-secret.txt Iv23liXXXXXXXXXXXXXX client-secret.txt > /tmp/github-app.json
   aws secretsmanager create-secret --name easier/hosted-dev/github-app --secret-string file:///tmp/github-app.json
   rm /tmp/github-app.json   # and delete the .pem and the secret files once stored
   ```

   The private key can be GitHub's download as is (PKCS#1); the control plane converts it to PKCS#8 when it starts.
   It refuses to start if the value is malformed (`EASIER_GITHUB_APP: …` in its log).
3. **The stack**: set the control-plane stack's `GitHubAppSecretArn` to the secret's full ARN (with its 6-character
   suffix). As with [Google sign-in](google-sign-in.md), this changes the execution role's policy, which
   `scripts/deploy/cfn-update.ts` refuses, so an admin makes the change set by hand with the admin service role,
   keeping every other parameter:

   ```bash
   export AWS_PROFILE=private AWS_REGION=eu-west-1
   export ARN=arn:aws:secretsmanager:eu-west-1:378529104742:secret:easier/hosted-dev/github-app-AbCdEf
   aws cloudformation describe-stacks --stack-name easier-hosted-dev-cp \
     --query 'Stacks[0].Parameters[].ParameterKey' --output json \
     | python3 -c 'import json,os,sys; print(json.dumps([{"ParameterKey": k, "ParameterValue": os.environ["ARN"]}
         if k == "GitHubAppSecretArn" else {"ParameterKey": k, "UsePreviousValue": True} for k in json.load(sys.stdin)]))' \
     > /tmp/cp-params.json
   aws cloudformation create-change-set --stack-name easier-hosted-dev-cp --change-set-name admin-github-app \
     --use-previous-template --capabilities CAPABILITY_NAMED_IAM --parameters file:///tmp/cp-params.json \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin
   aws cloudformation wait change-set-create-complete --stack-name easier-hosted-dev-cp --change-set-name admin-github-app
   aws cloudformation describe-change-set --stack-name easier-hosted-dev-cp --change-set-name admin-github-app \
     --query 'Changes[].ResourceChange.[Action,LogicalResourceId,Replacement]' --output table
   # Expect exactly: CpExecutionRole (Modify), CpTaskDefinition (Modify, replaced: a new revision), CpService (Modify).
   aws cloudformation execute-change-set --stack-name easier-hosted-dev-cp --change-set-name admin-github-app
   aws cloudformation wait stack-update-complete --stack-name easier-hosted-dev-cp
   ```

   `--use-previous-template` needs a stack already running a template that has the `GitHubAppSecretArn` parameter, so
   deploy this release first (see the release order below). ECS injects the whole secret as `EASIER_GITHUB_APP`. The
   control plane logs `GitHub deploys are on (GitHub App <slug>)` at startup, `GET /v1/github` answers
   `{"enabled":true,…}`, and the dashboard shows the GitHub cards. The App's **Advanced → Recent deliveries** page
   on GitHub should show `200` for its ping.
4. **Check it on a test repository** (this is the acceptance check for issue #13):
   1. **Settings → GitHub → Connect GitHub**, authorize, then **Install or choose repositories** and pick a test
      repository (a private one exercises the most). You come back to Settings with the repository listed.
   2. Create an app from the repository: **New app → GitHub**, pick the repository, **Create and deploy** (or **Settings →
      GitHub → Create app** next to it, which opens the same dialog with it chosen). The app's page opens saying it is
      deploying, and the branch's head deploys. Linking an existing app (its **Settings** tab → **Link and deploy**)
      is the same call. Linking calls `GET /repos/{repo}/collaborators/{login}/permission` with the installation's token, so
      this step also checks that the App's **Metadata: Read-only** permission is enough for that endpoint. If linking
      answers `github_request_failed` and GitHub says `Resource not accessible by integration`, the App's permissions
      are wrong: check them on the App's page, and accept the updated permissions on the installation. To check that
      read-only access is refused, have a collaborator with **Read** access to the repository try to link it. They
      get `github_access_lost`.
   3. Push to the branch. A new release appears (the app's log says `git`), built from the pushed commit.
   4. Open a pull request from a branch of the same repository. A preview `pr-<n>-<app>` appears, and the App comments
      on the pull request with its link. Push again and the same comment updates.
   5. Close the pull request. The preview is deleted and the comment says so. Reopening it restores the preview.

**Local development:** `EASIER_GITHUB_APP="$(cat github-app-dev.json)" bun run --cwd apps/control-plane dev` with the
development App.

**Rotating.** The private key: generate a second key on the App's page, put it in the secret, force a new
control-plane deployment (ECS reads secrets when a task starts), then delete the old key on GitHub. The client
secret works the same way. The webhook secret can only have one value at a time: change it on the App and in the secret
together, then force a deployment. Deliveries in between fail with 401. GitHub doesn't retry them, so redeliver them
from **Advanced → Recent deliveries**. **Turning it off:** clear `GitHubAppSecretArn` with the same hand-made change set
(`ARN=`). The webhook then answers 503 and the dashboard hides the GitHub cards. Connections and links stay in the
database and work again once the App is back.

**Release order:** deploy the **control plane** first (it adds the tables, the routes and the `GitHubAppSecretArn`
parameter, and stays off without the secret), then the **dashboard**: until a control plane with `/v1/github` answers,
the dashboard just shows no GitHub cards. Then set the parameter (step 3). A rollback of the control plane to before
this release leaves the new tables unused. It doesn't read `EASIER_GITHUB_APP`, so remove the parameter first,
because the old template doesn't have it.

## How it works

- **Connecting.** **Connect GitHub** is a form post to `POST /github/connect` (from the dashboard's origin, with the
  person's browser session). It creates a connect flow (a random `state`, bound server-side to the Easier user, for 10
  minutes) in `oauth_flows`, gives the browser a short-lived `__Host-easier_oauth_<state…>` cookie with the flow's
  handle (only its hash is stored), and redirects to GitHub's authorization page. `GET /github/callback` takes the flow
  (single use) only with that cookie and that `state`, and only from the same user's session. It then redeems the code
  for a user-to-server token, asks GitHub which installations of the App that GitHub user can access and which
  repositories they can access in each (`GET /user/installations`, `GET /user/installations/{id}/repositories`), and
  records the answer: `github_connections` (the GitHub account), and `github_repo_access`, which replaces the previous
  answer. The token is used for those calls only and never stored. **Refresh** runs the same flow again (GitHub
  answers at once for an account that already authorized the App). At most 1,000 repositories are recorded per
  connection.
- **Installing.** **Install or choose repositories** opens the App's installation page on GitHub. GitHub then sends
  the browser to the setup URL, `GET /github/setup`, which starts a new connect flow for the signed-in person.
- **Linking.** `PUT /v1/apps/:id/github` `{repository_id, branch?}` (a person who is an editor of the app; agents get
  `403 human_required`) links the app to a repository from the person's own `github_repo_access`. It first asks GitHub
  about the repository with the installation's token (`GET /repositories/{id}`: it must still exist and be reachable,
  and its current name is used), then asks for the person's current permission on it, which must be `write` or
  `admin`, whether the repository is private or public (below). The branch name must be a valid git branch name (no
  `..`, no leading `-`, no leading or trailing `/`, no `//`, no `.lock` suffix). The link (`github_app_links`) records
  the installation, repository id, branch (the repository's default branch unless given), who linked it and a new
  `link_id`. The branch's current head then deploys in the background exactly as a push would (below). A preview app
  can't be linked (its parent can). `DELETE` unlinks (agents may unlink).
- **Deploying.** Every delivery must carry the webhook secret's HMAC (`X-Hub-Signature-256`, compared in constant time),
  or it is refused with 401. A push to a linked branch, and a pull request's head, deploy the exact commit. The control
  plane downloads GitHub's zip archive of that commit (`/zipball/<sha>`, at most 50 MB, read as a stream and cut off
  beyond that) with an **installation token scoped to that one repository**. Tokens are minted with the App's JWT,
  cached in memory for 59 of their 60 minutes, and never written anywhere. The archive is extracted within the
  release limits. A repository with a `build` script is built in CodeBuild in production (above; in-process only in
  development), and its release is fenced like any other: its output goes live only while its claim is still the latest. Submodules and Git LFS objects aren't in GitHub's archives. GitHub answers the
  archive request with a redirect to a signed URL on `codeload.github.com`; the control plane follows it itself,
  without the installation token, and the whole download has a time limit. A deploy that fails (quota, the content
  scan, a too-large archive, lost access, GitHub not answering: `github_unavailable`) says why in the app's log.
- **Order.** Every deploy from GitHub is published as the app's owner (nothing deploys while the owner is suspended).
  Within one control-plane task, one app's GitHub deploys run one at a time, in the order they arrived. That queue is
  per task: with several tasks (or a deploy and a rolling restart), deliveries for the same app can run at the same
  time on different tasks, and the database fence below is what keeps them in order.
  - A branch deploy (a push, or linking) first checks with GitHub that its commit is the branch's head
    (`GET /repos/{repo}/git/ref/heads/{branch}`), then claims the next number of the link (`push_seq`).
  - After the download (and build), right before publishing, the linker's authority is checked again (an Easier
    account, not suspended, still an editor of the app, `write` or `admin` on GitHub), the commit must still be the
    branch's head, and the claim must still be the link's latest under the same `link_id`. If another deploy claimed
    meanwhile but the commit is still the head (two deliveries of the same head on two tasks), the deploy claims again,
    at most twice, so they can't all give up.
  - The release carries its claim (`releases.deploy_fence`). The transaction that creates the release and the one
    that makes it live check it again, wherever and whenever that happens: after the upload, or when a Lambda or ECS
    build finishes on any task. A release whose claim is no longer the latest, or whose app was unlinked or linked
    again, never goes live (a build is failed with "Not activated", an ECS rollout restores the live release).

  Skips are recorded as `github.deploy_skipped` in the app's log. So a newer push wins over an older one still
  downloading or uploading, an unlink or a new link drops deploys in flight, and a late or replayed older push never
  rolls the app back.
- **PR previews** work as described in [PR previews](pr-previews.md). After each preview deploy, the App creates or
  updates its one comment on the pull request (per parent app). The comment is found by the id stored on the PR's row
  or, if that was never stored, by a hidden marker in comments **written by the App itself**, so a person quoting the
  marker can't redirect the updates. When the pull request closes, the comment says the preview was deleted.
- **Access GitHub takes away.** An uninstalled App (`installation.deleted`) and repositories removed from an
  installation (`installation_repositories.removed`) unlink the apps linked to them (audited as `github.unlinked`)
  and drop the recorded access. Adding a repository back doesn't resume deploys: someone links it again. A person who
  revokes the App's authorization on GitHub (`github_app_authorization.revoked`) is disconnected. **Disconnect** in
  Settings does the same (people only). Their links stay, but stop deploying (below).

### Security: who can deploy which repository

The App is installed on accounts and organizations that Easier doesn't control. The risk is that an Easier user gets a
repository they can't read on GitHub deployed into an app they control, or gets their own code deployed into someone
else's app. That would be source theft through Easier, or an account takeover of the app. These are the cases
considered:

- **A spoofed installation id.** After an installation, GitHub appends `installation_id` to the setup URL. Anyone can
  put any id in that URL, including the id of another organization's installation, and send a signed-in user to it.
  Easier **never uses that parameter**. Which installations and repositories belong to someone comes only from GitHub's
  answer to that person's own user-to-server token. So installing the App, or knowing an installation id, gives
  nobody access to a repository they can't access on GitHub themselves.
- **Login CSRF: attaching an attacker's GitHub account to a victim's Easier account.** An attacker completes the
  authorization as themselves and sends the victim the callback URL (their code, their `state`). If it worked, the
  victim's Easier account would hold the attacker's repositories, and the victim's apps could be linked to code the
  attacker controls. It doesn't work: the callback needs the flow cookie of that `state`, which only the attacker's
  browser has, and the flow's user must be the session's user. A callback without both does nothing, and a crafted
  callback can't cancel a flow in progress either.
- **The reverse: a victim's GitHub account attached to an attacker's Easier account.** The attacker starts a flow
  and sends the victim the GitHub authorization URL. The victim authorizes, and GitHub sends the victim's browser to
  the callback. The flow cookie is in the attacker's browser, not the victim's, so nothing is recorded. The code goes
  only to the registered callback URL.
- **Access lost later on GitHub.** Someone links a repository and then leaves the organization, or is made read-only.
  Their Easier app must not keep receiving its pushes. So when linking, and before every deploy (pushes, PR previews
  and the deploy at link time), for private and public repositories alike, the control plane asks GitHub (with the
  repository's installation token) for the current permission of the GitHub account that linked it
  (`GET /repos/{repo}/collaborators/{login}/permission`). It must be `write` or `admin` (that legacy field reports
  `maintain` as `write` and `triage` as `read`), and the account must resolve to the same GitHub user id as when it
  was connected, since a login can be renamed and taken by someone else. Anything else (`read`, `none`, an unknown
  account, a disconnected linker) stops the deploy, recorded as `github.access_lost` in the app's log. The
  `private` flag recorded at connect time is never used for this.
- **Access lost later in Easier.** A link rests on its linker's authority over the app. Before every deploy, the
  person who linked it must still have an Easier account, not be suspended, and still be the app's owner or editor.
  Otherwise the app is unlinked (`github.unlinked`) and the app's log records `github.access_lost`: an editor whose
  grant is revoked can't keep deploying their repository into the app.
- **Several Easier users, one repository.** Each link rests on its own linker's access. Having write access to a
  repository on GitHub is what lets a person link it. Being an editor of the app is what lets them change where the
  app deploys from.
- **Pull requests from forks** get no preview. Their code (anyone's) would be served under the parent's sharing to its
  audience, at a hostname they trust.
- **Least privilege.** The App asks for read access to contents and metadata and write access to pull requests (for
  the comment) only. Installation tokens are minted per repository. User tokens are used during the callback and then
  discarded, and only the GitHub user id, login and the list of accessible repositories are kept. The private key,
  client secret and webhook secret live only in Secrets Manager, injected into the task as one secret value (never a
  plain environment variable of the task definition).
- **Replays and out-of-order deliveries.** GitHub signatures carry no timestamp, so a captured delivery can be
  replayed. A replayed (or late) push deploys only if its commit is still the branch's head, checked with GitHub
  before the download and again right before publishing, so an old push never rolls the app back (see **Order**).
  Replayed pull request events are ordered by their `updated_at`, so an old one never undoes a newer one
  ([PR previews](pr-previews.md)). `updated_at` counts whole seconds, so an update whose time ties the recorded one
  is applied only if its commit is the PR's head on GitHub now (`GET /repos/{repo}/pulls/{number}`). If GitHub can't
  answer that, the update is neither applied nor dropped: the app's log records `github.deploy_failed` and the
  delivery fails (a 5xx answer), so it can be redelivered from the App's settings (or a new push sends a new one).
  Right before a preview is published, GitHub is asked again: the PR must be open with that commit as its head, and
  the linker's authority is checked as for a push. The preview's release carries the PR update it was made for, and goes live only
  while that update is still the PR's latest, the PR is open and the parent is still linked the same way.
  Redelivering a pull request event can build the preview a second time: the earlier build's publish is fenced out, so
  the only cost is one extra build. A preview of a repository with a `build` script is built in CodeBuild too (and counts
  its build minutes against the owner); it goes live when the build is published, and a PR that closes meanwhile deletes
  the preview, so the output is never published. The PR comment says the preview is building and that the preview app's logs
  show the build's progress and any error; it is not edited when the build ends.
