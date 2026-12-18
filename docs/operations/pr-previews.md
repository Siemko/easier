# PR previews

An app linked to a GitHub repository through the [GitHub App](github-app.md) gets a preview app
`pr-<number>-<slug>` for each pull request, owned by the app's owner and following its sharing ([below](#sharing)), and
the App keeps one comment on the pull request with the preview's link (updated on each push, and when the pull request
closes). Pull requests from forks get no preview: their code would be served to the parent's audience. The association of
parent app, repository (GitHub's immutable repository id) and pull request with the preview is stored
(`pr_previews`), so only that preview is ever deployed into or deleted: an app that merely has a matching slug is
never adopted. Each pull request event changes the pull request's recorded state when the webhook arrives, before
any work is queued, in the order of GitHub's `pull_request.updated_at` (a late or redelivered webhook never undoes a
newer event; at the same time, a close beats an open), and bumps its generation. Closing (or merging) the pull request
deletes the preview at once, like the owner's delete. The clone, build and publish queued for an update run in the
background under the generation they were queued at and do nothing once the pull request is closed or has a newer
event, so a delayed job never brings back a closed pull request's preview; a close that lands during a publish
deletes the preview again afterwards. Each update deploys the pull request's head commit, fetched with the App's
installation token. Reopening the pull request restores the preview its close deleted, with its data, within 30 days of
the close; after that its runtime data is purged ([Data retention](data-retention.md)) and a reopened pull request gets a
new, empty preview. A preview
the owner deleted stays deleted while the pull request is open (and is purged after 30 days too). The dashboard's own previews are
Vercel's (one deployment per pull request push); Vercel doesn't delete them when the pull request closes, its
deployment retention policy (project settings) does. Keep Deployment Protection on for previews and Git fork
protection on, so a fork's pull request doesn't build with the project's environment variables until someone approves
it.

## Sharing

A preview follows its parent's sharing. Share the parent app, not the preview.

- **What is copied, and when.** Each deploy into a preview, and its restore when its pull request reopens, copies the
  parent's visibility and makes the preview's grants exactly the parent's (a deleted parent's: private, grants left
  alone): grants the parent doesn't have are removed, the parent's are added with the parent's role. The copy runs when
  the deploy's job takes the preview, under the pull request's lock and only while the pull request is open and the
  job's event is its latest (the check the publish makes): a job overtaken by a close, reopen or newer push never
  touches the preview's sharing, and a deleted preview is never changed.
- **Visibility.** Narrowing the parent (or deleting it) narrows its live previews at once; widening it reaches them
  at their next deploy.
- **Grants.** Every change of the parent's grants (a person added or removed, a role changed) reaches its live
  previews at once, in the same transaction. It runs under the owner's account lock, like the deploy's copy, so a
  copy running at the same time can't bring back a revoked grant; the person changing the sharing is checked again
  under that lock (an editor removed meanwhile can't change sharing or decide an approval), and so is the app: the
  sharing of an app deleted meanwhile can't change (404), and a pending approval of a deleted app can't be approved
  (it expires; denying it is still recorded). Deleted previews are never synced.
- **Owner.** The preview's owner grant is its own and always stays.
- **Audit and IAPs.** Each preview whose grants or visibility change this way gets an `app.share.updated` audit
  event (grants: who was removed and who was added or changed) and one ACL event for the IAPs, committed with the
  change. A copy that changes nothing records and sends nothing.
- **Changing a preview's own sharing is refused** ([#24](https://github.com/Siemko/easier/issues/24)): every sync
  would undo it, so `PUT /v1/apps/<preview>/shares` answers `409 {"error":"preview_follows_parent","parent":{"id",
  "slug"},"message"}` for people and agents alike (before an agent's approval is asked for). To give a reviewer a
  preview, add them to the parent. A sharing change filed on a preview before #24 (an access request, an agent's
  request) expires when approved, with the same 409 and an `approval.expired` audit event (which doesn't name the
  parent: a preview's log is read by its editors).
- **`is_preview` and `preview_of`.** App payloads (`GET /v1/apps`, an app's status, its shares, deploys) carry
  `is_preview` (true for a preview of a live parent) and `preview_of: {id, slug}`; the dashboard shows "Preview of
  <parent>" and a read-only Share dialog pointing at the parent's. `preview_of` is null for other apps, and for a
  viewer who can't open the parent (a preview widened or shared on its own before #24): the parent isn't identified
  to them (no id or link, `parent: null` in the 409), though a preview's slug, `pr-<number>-<parent slug>`, usually
  still contains the parent's slug. They see "Preview" and the same read-only dialog.
- **Access requests.** Someone without access who asks for it on a preview's sign-in page files the request against
  the parent (its payload's `via_preview` names the preview; the approvals list says "asked from its preview").
  Approving it adds them to the parent, and so to its previews.
- **A deleted parent.** Its previews stay (narrowed to private) but follow nothing: `is_preview` is false, and
  their sharing and access requests work as for any other app. A deploy job still queued for one only keeps it
  private; it no longer copies the deleted parent's grants over what was shared since.

Previews made before grants were synced this way are synced once when the control plane starts (each preview once,
audited as `system`, with an ACL event only when something changed).
