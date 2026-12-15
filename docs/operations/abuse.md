# Abuse, public-sharing guardrails and incident response

Public apps on `*.apps.easier.sh` (and `*.easierapps.online`) are the main phishing and malware-hosting risk of open
sign-up. Easier layers four controls:

1. **Public-sharing guardrail** — new accounts, on Free and Pro alike, cannot make apps `public`, or `org`-wide on
   consumer email domains (`gmail.com`, `outlook.com`, `yahoo.com`, `icloud.com`, `proton.me`, …), until an operator
   approves them (or an operator moves the account to an operator plan, `internal`). Paying for Pro isn't a review.
2. **Deploy-time static scan** — every deploy is scanned for obvious phishing kits, credential-harvesting forms,
   crypto seed-phrase collectors, payment-card forms, and exfiltration endpoints (`content-scan.ts`).
3. **Abuse reporting** — every response the IAP serves for a public app carries a tamper-proof `X-Easier-Report-Abuse`
   header, and `/__easier/report` on any hosted app redirects to the control plane's report form (`/report`). Reports
   email all configured operators (`EASIER_OPERATOR_EMAILS`) immediately.
4. **Operator tooling** — the **Trust & safety** page (`/ops/abuse`), the `/v1/ops/abuse/*` API, and
   `scripts/ops/abuse.ts` let operators triage reports, approve or revoke public sharing, quarantine apps (with an
   operator hold owners cannot lift), clear false-positive scan flags, and suspend accounts.

---

## 1. Public-sharing guardrail

### Who is allowed to share publicly
An account may make apps `public` (or `org`-wide when its email domain is a consumer provider in
`CONSUMER_EMAIL_DOMAINS`, [`guardrails.ts`](../../apps/control-plane/src/guardrails.ts)) when:
- Its plan is an operator's (`internal`; the self-serve plans, Free and Pro, both need the review: the owner's
  decision with billing, [billing.md](billing.md)), **or**
- An operator approved the account (`users.public_sharing_approved_at > 0`). Accounts that existed before this
  migration were approved automatically once (`migration:existing`).

Suspended accounts can never widen sharing.

### Where it is enforced
Every path that widens sharing goes through the same check (`AbuseStore.assertCanWidenSharing` / `canPreviewInheritVisibility`):
- **API / Dashboard / CLI** (`PUT /v1/apps/:id/shares`) — enforced inside `Apps.updateSharing` under the owner's
  account lock.
- **MCP / Agent approval links** — pre-checked on `PUT /v1/apps/:id/shares` before an approval link is created, and
  checked again inside `Approvals.decide` when a human approves.
- **GitHub PR previews** — `Apps.copyAclToPreview` checks `canPreviewInheritVisibility`; if the owner is not eligible
  (or the parent app is content-flagged or under an operator hold), the preview's visibility is capped to
  `restricted`. A parent under an operator hold gets no new or restored previews.

### Handling a review request
When refused (`403 public_sharing_requires_review`), the user can still share with specific people by email, or click
**Request review** in the Share dialog / Settings (`POST /v1/me/public-sharing-review`). Operators receive an email
and see the account in **Operators → Trust & safety** (`/ops/abuse`) or `bun scripts/ops/abuse.ts reviews`.

Check the account's apps and email domain, then approve (or suspend if clearly malicious):

```bash
bun scripts/ops/abuse.ts reviews
bun scripts/ops/abuse.ts account alice@gmail.com
bun scripts/ops/abuse.ts approve-public alice@gmail.com --operator you@example.com --reason "legit portfolio app"
# To revoke approval later (blocks new public widenings; quarantine existing abusive apps separately):
bun scripts/ops/abuse.ts revoke-public alice@gmail.com --operator you@example.com --reason "policy violation"
```

---

## 2. Abuse reporting

- **Entry points on apps**:
  - `X-Easier-Report-Abuse: https://api.easier.sh/report?app=<appId>` response header on every response the IAP serves
    for a `public` app (stripped or replaced on every upstream response so apps cannot forge or remove it; apps' HTML
    is never modified).
  - `GET /__easier/report` on any routed app host (public, restricted, or quarantined) responds `302` to
    `https://api.easier.sh/report?app=<appId>` (with an optional validated relative `&path=…`).
- **Control-plane form & API**:
  - `GET /report` / `POST /report` (hosted on the control-plane origin so an app's JS or service worker cannot intercept
    or spoof it) and `POST /v1/abuse/reports`.
  - Rate-limited per hashed client address (`10/hour` total, `5/hour` per app) with a hidden honeypot field. The
    address is the rightmost `X-Forwarded-For` entry (the one the ALB appended), IPv6 grouped by /64; requests without
    one share a single bucket.
  - Operator email for user reports is capped at 30 per hour across all reporters, counted by reports recorded.
    Reports beyond that are still recorded (with `notify_error = 'email_rate_limited'`) and appear in `/ops/abuse`.
    Scanner reports aren't capped.
  - Inserts into `abuse_reports`, records an `abuse.reported` audit event, and immediately sends an email to
    `EASIER_OPERATOR_EMAILS` (usually delivered in a few seconds via SES/Resend).

Make sure `EASIER_OPERATOR_EMAILS` is set on the control-plane task definition in production; if empty, reports are
still stored in `abuse_reports` and visible in `/ops/abuse` and `scripts/ops/abuse.ts reports`, but no email is sent.

---

## 3. Deploy-time phishing scan

Every deploy runs `scanForPhishing` ([`content-scan.ts`](../../apps/control-plane/src/content-scan.ts)) before creating
a release:
- Looks for combinations of signals (`FLAG_THRESHOLD = 5`): credential inputs (`type="password"`, seed-phrase
  collectors, payment-card forms) combined with exfiltration endpoints (Telegram Bot API, Discord webhooks, form-to-email
  collectors, Apps Script collectors), external form actions, brand impersonation in titles/headings (excluding OAuth
  `"Sign in with …"` buttons), PHP phishing-kit mailers/antibots, or obfuscated HTML blobs.
- **Public apps** (or consumer-domain `org` apps): the deploy is **refused** (`422 content_flagged`), a scanner report
  (`source = 'scanner'`) is filed, and operators are emailed. The app isn't flagged, because its live release didn't
  change. It keeps the refused findings so an operator can clear them.
- **Private apps**: the deploy succeeds so internal prototypes are not disrupted, and the app is flagged
  (`apps.content_flagged_at`). If anyone later tries to make the app public (or consumer-`org`), sharing is refused
  (`422 content_flagged`) and operators are alerted.
- The flag follows the live release: a clean release going live (deploy, build or rollback) clears
  `content_flagged_at`, and a flagged one sets it. A clean release never clears it while another flagged release of
  the app may still go live (its upload or build in flight), so the app can't be widened under it. Each release keeps its own findings
  (`releases.content_flag_summary`), so a rollback to a flagged release is checked like a deploy of it and refused on a
  public app.
- **False positives**: inspect the app and clear its flag. The clearance (`apps.content_cleared_fingerprint`) covers
  **those findings only**, compared without file paths so that a bundler renaming files doesn't undo it. A release with
  the same findings passes, and a release with different findings is flagged or refused as usual. Clearing again covers
  the app's latest findings instead.
- Releases deployed before this feature have no recorded findings, so they count as clean when they go live again.

```bash
bun scripts/ops/abuse.ts clear-flag my-app --operator you@example.com --reason "verified legit login prototype"
```

---

## 4. Incident response playbook

### A phishing or malware report arrives
1. **Inspect** — open the link in the email (`/ops/abuse`) or run:
   ```bash
   bun scripts/ops/abuse.ts reports --status open
   bun scripts/ops/abuse.ts account <owner-email>
   ```
   **Do not** enter credentials or download binaries from a reported app; inspect metadata, audit logs, and release
   files from S3/storage if needed.
2. **Take down the app immediately** — click **Quarantine app** in `/ops/abuse`, or run:
   ```bash
   bun scripts/ops/abuse.ts quarantine <app-slug-or-id> --operator you@example.com --reason "phishing report abr_…"
   ```
   What happens in one transaction:
   - Sets `state = 'quarantined'` and `operator_quarantined = 1` (the owner/editors receive `403 operator_quarantined`
     if they try to resume it).
   - Stops any running ECS container task (`preemptStop`).
   - Publishes `app.state = quarantined` to the IAP outbox — IAPs immediately return `451 Unavailable For Legal Reasons`.
   - Records `operator.app.quarantined` on both the app and `account:<owner_id>`.
   - Holds the app's live PR previews the same way. Resuming the parent doesn't resume them; resume each preview on
     its own if needed.
3. **If the account is malicious (repeat offender, phishing kit, spammer), suspend it** — click **Suspend owner** in
   `/ops/abuse`, or run:
   ```bash
   bun scripts/ops/abuse.ts suspend <owner-email> --operator you@example.com --reason "phishing kit (abr_…)"
   ```
   What happens in one transaction:
   - Marks `users.suspended_at` and refuses all future sign-ins, magic-link requests, API calls (`403 account_suspended`),
     and GitHub webhook deploys.
   - Bumps `session_ver`, deletes every token (browser sessions, CLI, agent, service), and publishes `user.revoked` to
     every environment's IAPs.
   - Operator-quarantines every non-deleted app owned by the account, stops container tasks, and publishes
     `app.state = quarantined` for each.
   - Audits `operator.account.suspended` and every quarantined app.
   (Operator accounts in `EASIER_OPERATOR_EMAILS` cannot be suspended by this action.)
4. **Close the report** — click **Resolve** (or **Dismiss** for invalid reports) in `/ops/abuse`, or:
   ```bash
   bun scripts/ops/abuse.ts resolve abr_… --operator you@example.com --note "app quarantined and owner suspended"
   ```
5. **Reversing a mistake**:
   ```bash
   bun scripts/ops/abuse.ts unsuspend <email> --operator you@example.com --reason "appeal verified"
   # Suspended accounts' apps remain quarantined until explicitly resumed one by one:
   bun scripts/ops/abuse.ts resume <app-slug-or-id> --operator you@example.com --reason "appeal verified"
   ```

### A deleted app's held name
An owner who deletes a reported or flagged app doesn't get its URL back for a fresh app: while the deleted app is
under operator quarantine, has a content flag nobody cleared, or has an **open** abuse report, creating or renaming an
app to its name is refused with `409 name_held_for_review` ("…that Easier is still reviewing…"; only the owner is
told, anyone else gets the usual taken-name error). The name stays held until an operator releases it:

- **Open report:** close it. `resolve <report-id>` (with `--dismiss` for an invalid one; step 4 above) frees the name
  at once, so close the reports of apps their owner deleted before an operator acted. Act on a report by its **app
  id**, not the slug it shows: once the name is released, that slug belongs to a new app, and `quarantine <slug>` would
  hit the new one.
- **Content flag:** `bun scripts/ops/abuse.ts clear-flag <app-id> --operator you@example.com --reason "…"` (the deleted
  app's id, from the report or the audit log), **then** `resolve` the app's open scanner report (`reports --status open`):
  a scan that flags an app also files a `scanner` report, and `clear-flag` doesn't close it, so the name stays held until
  both are done.
- **Operator quarantine:** nothing in `scripts/ops/abuse.ts` lifts it, because `resume` (like `quarantine`) refuses
  deleted apps. The hold is the flag `apps.operator_quarantined` on the deleted row, so releasing a name that was
  held by mistake takes a manual update from a one-off task, guarded so it can only touch a deleted, held app:

  ```sql
  UPDATE apps SET operator_quarantined = 0
   WHERE id = '<app-id>' AND state = 'deleted' AND operator_quarantined = 1;
  ```

  Check that exactly one row changed (a live quarantined app must be resumed with `resume`, never this). There is no
  audit event for it, so note it in the incident record.

  Otherwise the name stays with the deleted app, which is what a confirmed phishing URL should do.

A **live** app is held the same way: while it is under operator quarantine, has an uncleared content flag or an open
abuse report, its owner can't rename it (`PATCH /v1/apps/:id` answers `409 held_for_review`, "This app is under review,
so it can't be renamed until the review is done"), because that would free the held URL for a fresh, unheld app to
serve the same content. Releasing it is the usual act: `resume`, `clear-flag` plus `resolve` the scanner report, or
`resolve` / `dismiss` the report. Nothing else changes about renaming.

Two consequences of counting an open report as a hold. Anyone can file a report (the per-IP report limits are the only
brake), so a single open report blocks the owner from renaming until an operator closes it. And a refused rename tells
the app's editors that it is under review, which can mean it has been reported. Both are accepted: an unreviewed
reported app must not be able to move its URL out from under the review.

### Running `scripts/ops/abuse.ts` in production
Run as a one-off task of the control plane's task definition (same `ops` helper as
[Data-plane tokens](dataplane-tokens.md) and [Quotas and plans](quotas.md)):

```bash
ops bun scripts/ops/abuse.ts reports
ops bun scripts/ops/abuse.ts quarantine bad-app --operator you@example.com --reason "report abr_123"
ops bun scripts/ops/abuse.ts suspend bad@gmail.com --operator you@example.com --reason "phishing kit"
```

### Checking the audit trail
Every report, review request, approval, revocation, quarantine, resume, flag clearance, and suspension is recorded in
`audit_events` under either the app ID or `account:<user_id>` (`operator.*`, `abuse.reported`, `app.content_flagged`,
`account.public_sharing.requested`).
