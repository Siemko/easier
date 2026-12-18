# App domain

Hosted apps are served at `<slug>.easierapps.online`. Until this move they were at `<slug>.apps.easier.sh`, the same
site as `www.easier.sh` and `api.easier.sh`: any app's page could set cookies for `easier.sh` and counted as same-site
for the API. `easierapps.online` is a registrable domain of its own, so apps are no longer same-site with the control
plane. Apps are still same-site with each other until `easierapps.online` is on the Public Suffix List (issue #6; see
[Sign-in, tokens and sign-out](sign-in-and-tokens.md)).

The move is a cutover: old `*.apps.easier.sh` links stop working (no redirect).

## How the domain is wired

| Piece | Where | What it does |
| --- | --- | --- |
| Hosted zone | Route 53 `easierapps.online`, `Z06550883TUOK3B9ACXSW` (registered at Vercel, NS pointed at Route 53) | Holds the wildcard record and the certificate's validation record. |
| Certificate and DNS | Data-plane stack `easier-hosted-dev`, parameters `AppDomain`, `AppHostedZoneId`, `CertificateArn` | With `AppHostedZoneId` set, the stack requests the certificate for `AppDomain` and `*.AppDomain` (DNS validation in the zone), and creates the alias `*.AppDomain` → ALB (A only: the ALB is IPv4). While `CertificateArn` is set it stays the HTTPS listener's default and the new certificate is attached beside it (`AppCertificateOnListener`, chosen by SNI): adding the new domain never changes the default, so there is no moment in the update when the old domain lacks its certificate. With `CertificateArn` empty, the new certificate is the default. Output `AppCertificateArn`. |
| The environment's app domain | Database, table `app_domains` (one row per environment) | Authoritative. Every hostname write (app create, rename) reads it under a row lock, so writes in flight finish before a move and later ones see the new domain. Seeded once, when a task starts and the row is missing: from the domain the environment's apps already use, else from `EASIER_APP_DOMAIN` (the control-plane stack's `AppDomain` parameter). Configuration never changes a stored domain; a task whose `EASIER_APP_DOMAIN` differs logs a warning. |
| App hostnames | `apps.hostname`, `<slug>.<domain>` (each label ≤ 63 characters, ≤ 253 in all; domains ≤ 210 characters) | Sent to the IAPs in their routes, used for app URLs, sign-in callbacks, the sign-in page's CSP `form-action` and crons' "Run now". A BYOC environment's apps use that environment's domain. New apps (and renames) can't take a reserved slug such as `login`, `auth`, `api` or `www` (`name_reserved`; the list is `RESERVED_SLUGS` in `store/records.ts`, see docs/04-auth-and-sharing.md): on a shared domain they would pass for part of the sign-in flow. An app that already has one keeps it, and a move never renames it. |
| Moving | `scripts/ops/app-domain.ts` (an operator command, one-off task) | Status and the dry run (the default) read through a read-only connection: no migrations, a `READ ONLY` transaction on Postgres, so they never write. With `--apply` (the only path that opens the store), stores the new domain and rewrites every app's hostname in one transaction, audited (`app.rehosted` per app, `env.app_domain.moved` on `env:<id>`), with a resync marker: every control-plane task closes the environment's IAP streams and the IAPs load a snapshot with the new hostnames. Slugs stay as they are. The dry run lists, per app, what would block the move: a slug an older release made that isn't a valid DNS label (e.g. ending with a hyphen) or is too long under the new domain, and a hostname another app holds; `--apply` refuses, changing nothing, while any is listed. `--rename-invalid` gives invalid slugs a deterministic new one, audited as `app.renamed`: the slug cleaned up, else with the app's short id, else that with `-2` … `-9`, the first no other app has or is planned to get (as a slug or a hostname); none free is listed as a problem. Lookups by slug still find legacy slugs. |
| Stale route events | `apps.route_version`, sent in every route | Bumped whenever an app's hostname changes, when it is deleted and when it is restored. An IAP drops a `route.upsert` older than the route it has, or, for a deleted app, at or below its tombstone (a restore is always newer than its delete); it ignores a `route.delete` older than the live route, and a tombstone never goes down. Snapshots carry the versions of apps deleted in the last 24 hours (`deleted_routes`; `apps.deleted_at`, backfilled on upgrade from each app's latest `app.deleted` audit event; the outbox keeps events an hour), read in the same statement as the live routes (and the whole snapshot, ACLs included, in one transaction: read-only `REPEATABLE READ` on Postgres); an IAP also drops a snapshot's route that its own tombstone is at or above and `route.delete` events theirs; an IAP's tombstones last until its next snapshot. So an event built before the move, a delete or a restore (a deploy's, published late) can't bring an old hostname or a deleted app back, or remove a restored one. |
| Hostname claims | `apps.host_claim`, sent in every route | Set to the next number above every claim so far whenever an app takes its hostname: a create, a rename, a restore, a released name and each app moved by an app-domain move (not a delete or a container-state change). Later claims of a name always have higher numbers, so an IAP keeps whichever of two apps claimed a hostname later, whatever order their events arrive in (#67). Apps from before are numbered on upgrade, in creation order. |
| Stale ACL events | `apps.acl_epoch`, sent in every ACL (events and snapshots) | Bumped by every change of an app's visibility or grants (and by deletes, restores and renames). Every route, ACL and state change publishes its IAP events through the outbox in its own transaction (sharing, approvals, deploys, previews following their parent, preview claims, deletes, PR preview close/retire, quarantine/resume, renames), the ACL before the route: a crash after the commit can't lose one, and a failed outbox write rolls the change back. An IAP drops an `acl.upsert` at or below the epoch of the ACL it holds (a grant delivered after its revocation, or replayed after a snapshot that already has a newer one); one without an epoch (an older control plane) applies as before; a snapshot replaces every ACL. Troubleshooting: [IAP sync](iap-sync.md). |
| IAP | — | Routes by the hostnames it is sent; its session cookie is host-only (`__Host-easier_sess`), valid on whatever host the app is on. Sessions don't carry over from the old host: users sign in once more. |
| Control-plane session cookie | `__Host-easier_cp_sess`, `SameSite=Lax` | Apps are another site now; Lax lets a signed-in user's navigation from an app to `/auth/authorize` carry the session ([details](sign-in-and-tokens.md)). |

The CLI, MCP server, dashboard and smoke test use the `url` the API returns. The control plane's allowed origins never
include app origins.

## Permissions

`.easier-dev/deploy.ts` deploys with the admin service role (`easier-hosted-dev-cfn-admin`), which can create the
certificate, the records and the listener certificate, so the cutover itself needs nothing else. The CI service role
`easier-hosted-dev-cfn` has no ACM permission and may change records only in the Cloud Map zone: a later CI deploy whose
change set touches `AppCertificate` or `AppWildcardRecord` (or a rollback of one) would fail; unchanged resources need
nothing, so day-to-day image deploys work. (`AppCertificateOnListener` is covered by its `elasticloadbalancing:*` on the
listener.) To let CI manage them too, an admin adds to `CfnServiceRole` in `infra/ops/easier-ops.yaml` (and a
parameter `AppHostedZoneId`, default `Z06550883TUOK3B9ACXSW`), then updates the ops stack:

```yaml
              # The data plane's app certificate (AppCertificate, tagged easier:env-id).
              - Sid: AppCertificateRequest
                Effect: Allow
                Action: acm:RequestCertificate
                Resource: "*"
              - Sid: AppCertificate
                Effect: Allow
                Action:
                  - acm:DescribeCertificate
                  - acm:DeleteCertificate
                  - acm:ListTagsForCertificate
                  - acm:AddTagsToCertificate
                  - acm:RemoveTagsFromCertificate
                Resource: !Sub "arn:aws:acm:${AWS::Region}:${AWS::AccountId}:certificate/*"
              # The app domain's zone: the certificate's validation record and the wildcard alias.
              - Sid: AppDomainZone
                Effect: Allow
                Action:
                  - route53:GetHostedZone
                  - route53:ListResourceRecordSets
                  - route53:ChangeResourceRecordSets
                Resource: !Sub "arn:aws:route53:::hostedzone/${AppHostedZoneId}"
```

(`route53:GetChange` is already allowed on `*`. A just-requested certificate may not carry its tags yet, so
`AppCertificate` is not conditioned on `aws:ResourceTag/easier:env-id`; the account holds only Easier.)

## Cutover

The examples use the `ops` helper from [Data-plane tokens](dataplane-tokens.md) (a one-off task of the control
plane's task definition) and `aws=(aws --profile private --region eu-west-1)`.

`.easier-dev/deploy.ts` (gitignored) needs two edits first:

- data plane: `"AppDomain=apps.easier.sh"` → `"AppDomain=easierapps.online", "AppHostedZoneId=Z06550883TUOK3B9ACXSW"`
  (keep `` `CertificateArn=${cert}` ``: it keeps the old domain served, and is the rollback);
- control plane: add `"AppDomain=easierapps.online"` to its `--parameter-overrides` (it only seeds; step 6).

1. **Release, fully rolled out.** Deploy a control-plane and an IAP version that include the stored app domain (the
   `Deploy` workflow, component `both`). Their templates add the parameters with no-op defaults. Before step 4, no
   task may still run an older control-plane image (it would write hostnames from its configuration): each service
   must show exactly one deployment, `PRIMARY` and `COMPLETED`, and every task on its task definition revision.

   ```sh
   "${aws[@]}" ecs describe-services --cluster easier-hosted-dev --services easier-hosted-dev-cp easier-hosted-dev-iap \
     --query 'services[].{service:serviceName,deployments:deployments[].[status,rolloutState,taskDefinition,runningCount]}'
   for s in easier-hosted-dev-cp easier-hosted-dev-iap; do
     "${aws[@]}" ecs describe-tasks --cluster easier-hosted-dev --tasks $("${aws[@]}" ecs list-tasks \
       --cluster easier-hosted-dev --service-name "$s" --query 'taskArns' --output text) \
       --query 'tasks[].taskDefinitionArn' --output text | tr '\t' '\n' | sort -u
   done   # one revision per service
   ops bun scripts/ops/app-domain.ts --env hosted-dev   # "apps are on apps.easier.sh (stored)" (read-only)
   ```

2. **DNS.** The registry must delegate to the zone (its TTL is 900 s), and nothing may forbid Amazon's CA:

   ```sh
   "${aws[@]}" route53 get-hosted-zone --id Z06550883TUOK3B9ACXSW --query DelegationSet.NameServers
   dig NS easierapps.online @"$(dig +short NS online. | head -1)" +norecurse +noall +authority
   dig +short NS easierapps.online @1.1.1.1
   dig +short CAA easierapps.online @1.1.1.1
   ```

   The first three must list the four `awsdns` servers (`ns-312.awsdns-39.com`, `ns-643.awsdns-16.net`,
   `ns-1248.awsdns-28.org`, `ns-1648.awsdns-14.co.uk`), not `ns*.vercel-dns.com`. CAA must be empty or allow
   `amazon.com` (Vercel's DNS serves CAA for letsencrypt.org, pki.goog and sectigo.com only, until the delegation
   moves). Resolvers may cache the old CAA answer for longer than the delegation's 900 s (Vercel's own TTL): if it
   still shows Vercel's issuers, ask the zone directly (`dig +short CAA easierapps.online @ns-312.awsdns-39.com`,
   empty) and retry the public resolvers a little later before concluding anything. Don't go on before: the
   data-plane update waits for the certificate's DNS validation.
3. **Data plane.** With the image tags running now (and the same `LAMBDA`, `CONTAINERS`, `SLEEP`, `SHIM` and
   `SHARED_DP_TOKEN` settings as the last deploy): `DP_ONLY=1 bun .easier-dev/deploy.ts <cpTag> <iapTag>`. The stack
   requests the certificate (minutes once validation resolves), attaches it to the listener beside the old one, which
   stays the default (`CertificateArn`: the listener itself isn't changed, so `*.apps.easier.sh` is never without its
   certificate), and creates `*.easierapps.online`. Nothing breaks: old URLs still work; new hostnames reach the IAP,
   which answers "App not found" until step 4. Check, ignoring cached negative answers (up to 15 minutes):

   ```sh
   dig +short A anything.easierapps.online @1.1.1.1
   curl -s https://anything.easierapps.online/healthz                  # {"ok":true,"service":"easier-iap"}, valid certificate
   alb=$(dig +short easier-hosted-dev-alb-252413412.eu-west-1.elb.amazonaws.com | head -1)
   curl -s --resolve "anything.easierapps.online:443:$alb" https://anything.easierapps.online/healthz
   curl -sI https://easier-smoke.apps.easier.sh/healthz | head -1     # the old domain still served
   "${aws[@]}" elbv2 describe-listener-certificates --listener-arn "$("${aws[@]}" elbv2 describe-listeners \
     --load-balancer-arn "$("${aws[@]}" elbv2 describe-load-balancers --names easier-hosted-dev-alb \
     --query 'LoadBalancers[0].LoadBalancerArn' --output text)" --query 'Listeners[?Port==`443`].ListenerArn' \
     --output text)" --query 'Certificates[].[CertificateArn,IsDefault]'   # old one default, the new one beside it
   ```

   **Stuck in `CREATE_IN_PROGRESS` on `AppCertificate`** (normally a delegation that isn't live): find the record ACM
   waits for and whether the public DNS sees it; cancel to roll back (the old setup stays), fix, retry.

   ```sh
   arn=$("${aws[@]}" acm list-certificates --certificate-statuses PENDING_VALIDATION \
     --query 'CertificateSummaryList[?DomainName==`easierapps.online`].CertificateArn | [0]' --output text)
   "${aws[@]}" acm describe-certificate --certificate-arn "$arn" \
     --query 'Certificate.DomainValidationOptions[].[DomainName,ValidationStatus,ResourceRecord.Name,ResourceRecord.Value]'
   dig +short CNAME <ResourceRecord.Name> @ns-312.awsdns-39.com   # written by CloudFormation
   dig +short CNAME <ResourceRecord.Name> @1.1.1.1                # empty: the delegation isn't live yet
   "${aws[@]}" cloudformation cancel-update-stack --stack-name easier-hosted-dev
   ```

4. **Move the apps.** Dry run (read-only; it never writes), read it, then apply:

   ```sh
   ops bun scripts/ops/app-domain.ts --env hosted-dev --to easierapps.online --operator you@example.com
   ops bun scripts/ops/app-domain.ts --env hosted-dev --to easierapps.online --operator you@example.com --apply
   ```

   In the dry run, check: the header says `app domain apps.easier.sh -> easierapps.online` (the `from` side is the
   stored domain; anything else means step 1 isn't done); `N app(s) would move:` lists every app (deleted ones
   included) as `<slug>: <slug>.apps.easier.sh -> <slug>.easierapps.online`, slugs unchanged; and it ends with
   `no problems: --apply would move them all`. Otherwise it lists `problem(s)` per app, and `--apply` refuses and
   changes nothing until they are resolved:
   - `'<slug>' isn't a valid DNS label` (a slug an older release made, e.g. ending with a hyphen) or
     `'<slug>.easierapps.online' is too long`: add `--rename-invalid` to both commands; the dry run then shows
     `(renamed to <new slug>)` for each. The new slug is the old one cleaned up, or with the app's short id (and `-2` …
     `-9`) when that is taken; `no new slug is free` means rename that app by hand first. Tell the app's owner (the
     slug is also its new URL).
   - `<hostname> already belongs to app <id> (environment <env>)`: another environment's app holds the name; resolve
     it (rename one of them) first.

   This is the cutover: from here old URLs answer "App not found" and new ones serve, once the IAPs reloaded (seconds:
   they log `[iap-sse] connected to …` again in `/easier/hosted-dev/iap`; the control plane logs
   `[sse] resyncing … the app domain moved to easierapps.online`). The smoke test follows the app's URL and
   alarms count 5xx, so neither fires. A stream that somehow stayed open gets the change at its next reconnect; to
   force one, `"${aws[@]}" ecs update-service --cluster easier-hosted-dev --service easier-hosted-dev-iap --force-new-deployment`.
5. **Check.** `curl -s https://api.easier.sh/v1/meta` reports `"app_domain":"easierapps.online"`; `GET /v1/apps` (with
   a token) returns `https://<slug>.easierapps.online` URLs; run the `Smoke` workflow (it checks the smoke app's URL is
   on that domain, then that a fresh deploy is served there). Then open the real app at its new URL in a browser signed
   in to the dashboard: it should pass through sign-in without asking for an email (the `SameSite=Lax` session), and
   serve the app.
6. **Control-plane parameter.** Run `bun .easier-dev/deploy.ts <cpTag> <iapTag>` without `DP_ONLY` (the data plane
   has nothing left to change): the control plane's `AppDomain` becomes `easierapps.online`. It only seeds, but keeps
   the configuration in line with the database: no startup warning, and an image rolled back to one from before the
   stored domain (which writes hostnames from its configuration) uses the right domain.
7. **Tell the app's owner** the new URL. Whatever calls the app by its old URL must be updated by hand: webhook
   senders (GitHub, Slack, Stripe…), OAuth redirect URIs registered with an identity provider, bookmarks and links.
8. **Retire the old domain** once satisfied (this ends the quick rollback):
   - In Vercel DNS for `easier.sh`, delete the wildcard CNAME `*.apps.easier.sh` → `easier-hosted-dev-alb-….elb.amazonaws.com`.
     **Keep** the validation record `_259cbf45bc828b36891c4ad6cb8ee779.apps.easier.sh`: the old certificate
     (`dd0cdcae-…`) also covers `api.easier.sh` and is on the control plane's ALB, and its renewal (before
     2027-06-25) needs every name's validation record.
   - Optionally make the new certificate the listener's default and drop the old one from it: `CertificateArn=`
     (empty) in `.easier-dev/deploy.ts`'s data-plane overrides, `DP_ONLY=1` deploy. The listener's default becomes
     the new certificate (already served for `*.easierapps.online`, so nothing changes for apps); in the cleanup,
     ELB refuses to remove `AppCertificateOnListener`'s entry, now the default ("Default certificate cannot be
     removed"): an expected `DELETE_FAILED` there, and the stack still ends `UPDATE_COMPLETE`. Check with the
     `describe-listener-certificates` command of step 3 (only the new one, default).
   - To retire the old certificate itself: request one for `api.easier.sh` only, switch the control-plane stack's
     `CertificateArn` (and `cert` in `.easier-dev/deploy.ts`) to it, then delete the old certificate and that
     validation record.

## Rollback

Before step 8 (old CNAME and old certificate still in place):

- **Apps:** `ops bun scripts/ops/app-domain.ts --env hosted-dev --to apps.easier.sh --operator you@example.com --apply`
  (dry run first, without `--apply`) moves every app back the same way (audited, IAPs resynced); old URLs work at
  once, since the old certificate is still the listener's default.
- **Control-plane parameter, if step 6 ran:** set `AppDomain=apps.easier.sh` back in `.easier-dev/deploy.ts`'s
  control-plane overrides and deploy, so the configuration matches the database again (and an image rolled back to
  one from before the stored domain writes the right one).
- **Data plane (optional):** `AppDomain=apps.easier.sh`, `AppHostedZoneId=` (empty), `CertificateArn` the old
  certificate: the listener isn't changed (the old certificate is still its default); CloudFormation removes
  `AppCertificateOnListener`, then deletes `AppCertificate` and the `*.easierapps.online` record.

A control-plane image rollback through the `Deploy` workflow (`reuse_images`) keeps the stack's template and so its
`AppDomain`; an image from before the stored domain writes hostnames from it, hence step 6. An older IAP image ignores
`route_version`, `acl_epoch` and `host_claim` (it applies every upsert, as before).

After step 8, a rollback also needs the `*.apps.easier.sh` CNAME back in Vercel DNS first, and, if the old
certificate was dropped from the listener, `CertificateArn` set to it again (`DP_ONLY=1` deploy) before moving the
apps back (that update switches the default before it re-attaches the new certificate: `*.easierapps.online` may
see the wrong certificate for a few seconds).
