# PR previews

An app connected to a GitHub repository (`git_repo_url`, through `EASIER_GITHUB_WEBHOOK_SECRET`) gets a preview app
`pr-<number>-<slug>` for each pull request, owned by the app's owner and with its sharing copied. The association of
parent app, repository (GitHub's immutable repository id) and pull request with the preview is stored
(`pr_previews`), so only that preview is ever deployed into or deleted: an app that merely has a matching slug is
never adopted. Each pull request event changes the pull request's recorded state when the webhook arrives, before
any work is queued, in the order of GitHub's `pull_request.updated_at` (a late or redelivered webhook never undoes a
newer event; at the same time, a close beats an open), and bumps its generation. Closing (or merging) the pull request
deletes the preview at once, like the owner's delete. The clone, build and publish queued for an update run in the
background under the generation they were queued at and do nothing once the pull request is closed or has a newer
event, so a delayed job never brings back a closed pull request's preview; a close that lands during a publish
deletes the preview again afterwards. Reopening the pull request restores the preview its close deleted; a preview
the owner deleted stays deleted while the pull request is open.

A preview mirrors its parent's sharing. Each deploy into it, and its restore on reopen, copies the parent's
visibility and makes its grants exactly the parent's: grants the parent doesn't have are removed, the parent's are
added with the parent's role. Each change of the parent's grants (a person added or removed, a role changed) applies
to its live previews in the same transaction, under the owner's account lock, so a deploy's copy running at the same
time can't bring back a revoked grant. A narrowing of the parent's visibility narrows its live previews the same way;
a widening reaches them at their next deploy. Each preview changed this way gets an `app.share.updated` audit event
and an ACL event for the IAPs, committed with the change. The preview's owner grant is its own and always stays.
Sharing can still be edited on a preview directly, but only until the next sync: a person added to a preview alone
loses it at the next deploy or change of the parent's grants. Share the parent app instead. The preview's AWS resources follow the app-delete gaps of [Lambda](lambda.md) and [container](containers.md) apps. The dashboard's own previews are
Vercel's (one deployment per pull request push); Vercel doesn't delete them when the pull request closes, its
deployment retention policy (project settings) does. Keep Deployment Protection on for previews and Git fork
protection on, so a fork's pull request doesn't build with the project's environment variables until someone approves
it.
