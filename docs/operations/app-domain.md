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
| Certificate and DNS | Data-plane stack `easier-hosted-dev`, parameters `AppDomain` and `AppHostedZoneId` | With `AppHostedZoneId` set, the stack requests the certificate for `easierapps.online` and `*.easierapps.online` (DNS validation in the zone), puts it on the IAP ALB's HTTPS listener (`CertificateArn` is then ignored) and creates the alias `*.easierapps.online` → ALB (A only: the ALB is IPv4). Output `AppCertificateArn`. |
| App hostnames | Control-plane stack `easier-hosted-dev-cp`, parameter `AppDomain` → `EASIER_APP_DOMAIN` | Each app's hostname is stored (`apps.hostname`, `<slug>.<AppDomain>`), sent to the IAPs in their routes and used for app URLs, sign-in callbacks, the sign-in page's CSP `form-action`, and crons' "Run now". |
| Moving apps | Control plane at startup (`Apps.rehostToAppDomain`) | When `EASIER_APP_DOMAIN` is set, every task moves the environment's apps whose hostname isn't `<slug>.<EASIER_APP_DOMAIN>`, in one transaction, with an `app.rehosted` audit event per app. In the same transaction it writes a resync marker: every control-plane task, old ones included, closes the environment's IAP streams, and the IAPs reconnect and load a snapshot with the new hostnames. Idempotent: later starts change nothing. It logs `[app-domain] <slug>: <old> -> <new>`; if it fails the task refuses to start (the deployment then rolls back). |
| IAP | nothing to change | Routes by the hostnames it is sent; its session cookie is host-only (`__Host-easier_sess`), so it is valid on whatever host the app is on. Sessions don't carry over from the old host: users sign in once more. |

Nothing else derives app URLs from the domain: the CLI, MCP server, dashboard and smoke test use the `url` the API
returns. The control plane's allowed origins never include app origins.

## Permissions

`.easier-dev/deploy.ts` deploys with the admin service role (`easier-hosted-dev-cfn-admin`), which can create the
certificate and records, so the cutover itself needs nothing else. The CI service role `easier-hosted-dev-cfn` has no
ACM permission and may change records only in the Cloud Map zone: a later CI deploy whose change set touches
`AppCertificate`, `AppWildcardRecord` or the HTTPS listener's certificate (or a rollback of one) would fail. Unchanged
resources need nothing, so day-to-day image deploys work. To let CI manage them too, an admin adds to
`CfnServiceRole` in `infra/ops/easier-ops.yaml` (and a parameter `AppHostedZoneId`, default
`Z06550883TUOK3B9ACXSW`), then updates the ops stack:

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

Only one real app exists, so the old links simply stop working. The outage for app URLs runs from step 3 (the listener
switches certificates: `*.apps.easier.sh` gets a certificate error) to the end of step 4 (the apps are moved), a few
minutes.

1. **Delegation.** The registrar (Vercel) must point at the zone's name servers, and they must answer:

   ```sh
   aws --profile private route53 get-hosted-zone --id Z06550883TUOK3B9ACXSW --query DelegationSet.NameServers
   dig +short NS easierapps.online @"$(dig +short NS online. | head -1)"   # the registry's delegation
   dig +short NS easierapps.online                                         # resolvers (may lag by the TTL)
   ```

   All must list the four `awsdns` servers (`ns-312.awsdns-39.com`, `ns-643.awsdns-16.net`, `ns-1248.awsdns-28.org`,
   `ns-1648.awsdns-14.co.uk`), not `ns1.vercel-dns.com`. Don't go on before: the data-plane update waits for the
   certificate's DNS validation, and fails after a long wait without it.
2. **Release.** Deploy a control-plane version that includes the app-domain move (the `Deploy` workflow). Its templates
   add the parameters with no-op defaults (`AppHostedZoneId` empty; the control plane's `AppDomain` defaults to
   `apps.easier.sh`), so nothing changes yet.
3. **Data plane.** In `.easier-dev/deploy.ts`, the data-plane overrides become `AppDomain=easierapps.online` and
   `AppHostedZoneId=Z06550883TUOK3B9ACXSW` (keep `CertificateArn=${cert}`: it is the rollback). With the image tags
   running now:

   ```sh
   DP_ONLY=1 bun .easier-dev/deploy.ts <cpTag> <iapTag>
   ```

   (With the same `LAMBDA`, `CONTAINERS`, `SLEEP`, `SHIM` and `SHARED_DP_TOKEN` settings as the last deploy.) The stack requests the certificate
   (`AppCertificate`, a few minutes once validation can resolve), switches the HTTPS listener to it and creates
   `*.easierapps.online`. Check: `curl -s https://anything.easierapps.online/healthz` answers
   `{"ok":true,"service":"easier-iap"}` with a valid certificate (the IAP answers `/healthz` for any host).
4. **Control plane.** Add `AppDomain=easierapps.online` to the control-plane overrides in `.easier-dev/deploy.ts` and
   run it without `DP_ONLY` (the data plane has no changes left). As the new tasks start, the first moves the apps:

   ```sh
   aws --profile private logs filter-log-events --log-group-name /easier/hosted-dev/control-plane \
     --filter-pattern '"[app-domain]"' --start-time $(( ($(date +%s) - 1800) * 1000 )) --query 'events[].message'
   curl -s https://api.easier.sh/v1/meta   # "app_domain":"easierapps.online"
   ```

5. **IAPs.** The move's resync marker closes every IAP stream; the IAPs log `[iap-sse] connected to …` again
   (`/easier/hosted-dev/iap`) and serve the new hostnames. A stream that somehow stayed open still gets the change at
   its next reconnect; to force one, restart the IAP service
   (`aws ecs update-service --cluster easier-hosted-dev --service easier-hosted-dev-iap --force-new-deployment`).
6. **Smoke test.** Run the `Smoke` workflow (or `EASIER_SMOKE_TOKEN=… bun run smoke`): it checks that the smoke app's
   URL is on the app domain `/v1/meta` reports, then that `https://easier-smoke.easierapps.online/` serves a fresh
   deploy. Open the real app at its new URL and sign in.
7. **Tell the app's owner** the new URL. Anything outside Easier that calls the app by its old URL (webhook senders
   such as GitHub or Slack, bookmarks, links in documents) must be updated by hand.
8. **Retire the old DNS** once satisfied (this ends the quick rollback): in Vercel DNS for `easier.sh`, delete the
   wildcard CNAME `*.apps.easier.sh` → `easier-hosted-dev-alb-….elb.amazonaws.com`. **Keep** the validation record
   `_259cbf45bc828b36891c4ad6cb8ee779.apps.easier.sh`: the old certificate (`dd0cdcae-…`) also covers `api.easier.sh`
   and is still on the control plane's ALB, and its renewal (before 2027-06-25) needs every SAN's validation record.
   To retire it fully, request a certificate for `api.easier.sh` only, switch the control-plane stack's
   `CertificateArn` (and `cert` in `.easier-dev/deploy.ts`) to it, then delete the old certificate and that validation
   record.

## Rollback

Before step 8 (the old wildcard CNAME still exists), in either order, both with the admin role through
`.easier-dev/deploy.ts`:

- **Control plane:** `AppDomain=apps.easier.sh`. The new tasks move every app back the same way (audit events, resync).
- **Data plane:** `AppDomain=apps.easier.sh` and `AppHostedZoneId=` (empty), `CertificateArn` the old certificate. The
  listener goes back to the old certificate first; CloudFormation then deletes `AppCertificate` and the
  `*.easierapps.online` record.

A control-plane image rollback through the `Deploy` workflow (`reuse_images`) keeps the stack's template and so its
`AppDomain`: an older image doesn't move apps, but creates new ones on the domain it is given, so hostnames stay
consistent.

After step 8, a rollback also needs the `*.apps.easier.sh` CNAME back in Vercel DNS first.
