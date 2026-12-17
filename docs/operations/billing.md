# Billing with Polar

Easier has two self-serve plans, per account (accounts are single-person; no seats or workspaces):

| Plan | Price | Limits |
| --- | --- | --- |
| **Free** | $0 (the free plan is the trial; there is no other) | [`PLANS.free`](../../apps/control-plane/src/plans.ts) |
| **Pro** | $12/month; a yearly price only if a yearly product is configured | [`PLANS.pro`](../../apps/control-plane/src/plans.ts) |

The limits and their rationale are in [Quotas and plans](quotas.md). [Polar](https://polar.sh) is the merchant of
record: it runs checkout, charges, VAT/sales tax, invoices, refunds and chargebacks, and the customer portal (cancel,
invoices, payment method). Easier only stores what Polar's subscriptions add up to. The public-sharing guardrails for
new accounts ([abuse.md](abuse.md)) apply on every plan, and so does the "Shared with Easier" line. Company/BYOC
deployments aren't self-serve billing.

Billing is **off** until the control plane has a Polar secret (`EASIER_POLAR`). While it's off there's no checkout,
the webhook answers 404, and plan-limit refusals point at `EASIER_UPGRADE_URL` as before.

## How it works

Code: [`billing.ts`](../../apps/control-plane/src/billing.ts) (the service, the loop),
[`store/billing.ts`](../../apps/control-plane/src/store/billing.ts) (records and the plan derivation),
[`polar.ts`](../../apps/control-plane/src/polar.ts) (Polar's official SDK, `@polar-sh/sdk`, API version 2026-10),
[`routes/billing.ts`](../../apps/control-plane/src/routes/billing.ts).

- **Checkout.** Settings → Your plan → **Upgrade to Pro** (or **Upgrade yearly**), and the **Upgrade to Pro**
  link on a plan-limit refusal's toast, call `POST /v1/billing/checkout`. That creates a Polar checkout session for the
  Pro product with the Polar customer's **external id set to our user id**, and the dashboard sends the person there.
  Only people can do this, not agent tokens, and only for their own account: a refusal on someone else's app (an
  editor deploying) tells them to ask the app's owner to upgrade. It's offered on Free, and on Pro whose subscription
  ended (its grace period). It's **refused while any recorded subscription of the account isn't over** in Polar's terms
  (active, trialing, past due, unpaid, incomplete, paused; anything but canceled/revoked/incomplete expired), pointing
  at the customer portal instead, so nobody pays twice. Coming back (`/settings?checkout=success`) changes nothing by
  itself: the card checks every few seconds until the webhook has moved the account to Pro, with the upgrade buttons
  disabled meanwhile. The prices shown are display constants (`PRO_PRICES` in `apps/web/src/dashboard/model.ts`, $12
  and $120): change them there when the Polar products' prices change. The limits shown come from the API (`PLANS.pro`).
- **Customer portal.** **Manage billing** (or **Update payment method** after a failed payment) calls
  `POST /v1/billing/portal`, which creates a short-lived Polar customer session for that external id. People cancel,
  switch monthly/yearly, download invoices and change their card there. It's open to every Polar customer of ours (a
  subscription recorded in any state, or a customer id), including one whose subscription is still `incomplete`: the
  checkout refusal tells them to fix the payment there. A `paused` subscription's refusal says to resume it there.
- **Webhook** `POST https://api.easier.sh/v1/billing/polar/webhook`. The SDK's `validateEvent` verifies every delivery
  (Standard Webhooks: HMAC-SHA256 over `webhook-id.webhook-timestamp.body`, at most 5 minutes of clock skew), and a bad
  one gets 403. A delivery is processed once: its `webhook-id` is recorded (`billing_events`) in the same transaction
  that applies it, so retries and redeliveries answer `{"outcome":"duplicate"}` and change nothing. A subscription's
  state is applied only if it's strictly newer than the recorded one (Polar's `modified_at`, kept to the microsecond),
  so out-of-order deliveries can't roll it back and the same version again is a no-op (`{"outcome":"stale"}`). The
  states of one subscription are applied one at a time, its first deliveries too: on Postgres a transaction advisory
  lock on the subscription id comes before anything else is read, and the version check is part of the write (an
  upsert that only replaces an older `modified_us`). The account locks are taken after the subscription's owner is
  read, all at once in id order; should the owner differ once they're held, the transaction rolls back and locks
  again (3 attempts, then the delivery fails and Polar retries it). Only
  `subscription.*` events matter; the others are acknowledged (202). If a subscription's customer now carries another
  user's external id, it moves to that account, and the account it left is derived again in the same transaction.
- **The plan** is derived from the account's recorded subscriptions of the configured Pro products, in the same
  transaction as the webhook and under the account's quota lock, so limits change at the next request:
  - an `active` subscription: **Pro** (`active`; renews or, if canceled, ends at the period's end);
  - a failed payment (`past_due`/`unpaid`): **Pro for 7 days from the failure** (`past_due`, the grace period); a
    recovered payment ends it. Polar keeps a `past_due_at` after a recovery, so each subscription keeps a recovery
    watermark (`billing_subscriptions.recovered_at`: when it was last recorded paid), through every later state. A
    `past_due_at` not after it is stale, and a new failure's grace starts when it's received. The failure time
    established then is kept through the whole unrecovered failure (`past_due` → `unpaid` → ended), so a later update
    carrying the stale `past_due_at` can't move the grace's start back;
  - an ended subscription (`canceled` after its period, or revoked): **Pro for 7 days from the end** (`ended`), or
    from the failed payment that preceded it, if no recovery was recorded after that failure (the end doesn't extend
    that grace). A subscription first seen already ended uses Polar's `past_due_at` only if it's within one billing
    period before the end (an older one is from a failure that recovered);
  - after the grace period, or never subscribed: **Free**.

  Billing only moves accounts between `free` and `pro`. An account on an operator's plan (`internal`) keeps it; its
  subscription is still recorded (`account.billing.changed` in its audit log).
- **The minutely sweep** (every task) moves accounts whose grace period ended to Free.
- **The hourly reconcile** (one task per hour, claimed through `scheduled_reports` like the weekly funnel email)
  lists every active Pro subscription from Polar's API (page by page), asks Polar about each subscription recorded as
  open that it didn't list, applies them like webhooks, and derives every billed account again. A delivery that never
  arrived (an outage, an endpoint Polar disabled) is fixed within the hour. It needs only read access to
  subscriptions. It stops asking about a subscription Polar answers 404 for (`billing_subscriptions.polar_gone_at`,
  logged as an error; a later webhook of it clears that) and about an unpaid one whose grace ended more than 30 days
  ago. It only derives accounts that have a recorded subscription: **an operator-set `pro` without a subscription is
  not reverted** (set it back with `scripts/ops/quota.ts`).
- **Every plan change** is audited under `account:<user id>` (`account.plan.changed`, actor `billing@polar`, type
  `billing`).

### Downgrades: what happens to apps

When an account goes from Pro to Free (after the grace period), **nothing is deleted, stopped or made private**:

- Apps beyond Free's `active_apps` (10) and `previews` (5) **can't be deployed**: the 10 oldest apps (by creation)
  stay deployable, newer ones are refused with 402 `quota_exceeded` (`scope: "app"`) saying the plan allows 10, only
  the oldest can be deployed, and to delete apps first (or upgrade). They keep serving their current release.
  Deleting apps brings the newest refused ones back within the limit.
- Always-on apps beyond Free's `always_on_apps` (0) go back to **sleeping when idle**, most recently turned on first
  (audited per app, `app.always_on.off` by `billing`). Apps that were always on before the limit existed are
  grandfathered and keep it (see [quotas.md](quotas.md#always-on-apps)).
- Other limits refuse new things only: more public apps, deploys over the daily count, builds over the month's
  minutes, storage over 1 GiB. Public apps stay public.

## Setting it up

Do everything in Polar's **sandbox** first (`https://sandbox.polar.sh`, a separate account and organization; Stripe
test cards), then repeat it in production. Sandbox and production have separate tokens, products and webhook secrets.

1. **Organization** (Polar dashboard → Settings): name `Easier`, support email, website `https://easier.sh`. In
   production, complete the payout account and Polar's review before taking real payments.
2. **Products** (Products → New product):
   - `Easier Pro`, recurring **monthly**, fixed price **$12**, no trial, no benefits needed (the plan comes from the
     subscription itself). Copy its product id.
   - Optional: `Easier Pro (yearly)`, recurring **yearly**, the price the owner decides (the dashboard shows
     `PRO_PRICES.year`, $120 today: keep them the same). Without it the dashboard offers only monthly. For people to
     switch between them in the customer portal, check that Polar's subscription settings allow customers to change
     plans.
   - **Tax behaviour: an owner decision.** Choose deliberately whether the prices are tax-**inclusive** ($12 is what
     the buyer pays, VAT taken out of it) or tax-**exclusive** ($12 plus VAT where due), in Polar's product/organization
     tax settings. The dashboard says "VAT may be added at checkout depending on your country", which is true for
     exclusive prices; with inclusive prices, change `VAT_NOTE` in `apps/web/src/dashboard/model.ts` to say so.
   - **Never change the product ids lightly.** A new product (a new price) means new ids in the secret: list the old
     ones in `legacy_product_ids`, or **everyone subscribed to them is moved to Free** at the next webhook or
     reconcile of their account, at once and with no grace period (their subscriptions no longer count as Pro).
3. **Organization access token** (organization settings, developers section → new token), name
   `easier-control-plane-<env>`, an expiry with a reminder to rotate (or none), scopes: `checkouts:write`,
   `customer_sessions:write`, `subscriptions:read`.
4. **Webhook** (Settings → Webhooks → Add endpoint): URL `https://api.easier.sh/v1/billing/polar/webhook` (the
   stack's `ApiHostname`), format **Raw**, a generated secret (copy it), events `subscription.created`,
   `subscription.updated`, `subscription.active`, `subscription.canceled`, `subscription.uncanceled`,
   `subscription.revoked`, `subscription.past_due`, `subscription.cycled`.
5. **The secret** (Secrets Manager, the control plane's account and region), one JSON value:

   ```bash
   aws secretsmanager create-secret --name easier/hosted-dev/polar --secret-string '{
     "server": "sandbox",
     "access_token": "polar_oat_…",
     "webhook_secret": "…",
     "pro_monthly_product_id": "…",
     "pro_yearly_product_id": "…",
     "legacy_product_ids": []
   }'
   ```

   `pro_yearly_product_id` is optional. `legacy_product_ids` (optional) lists former Pro products whose subscriptions
   still count as Pro (never offered at checkout). `server` is `sandbox` or `production` and must match the token's.
6. **The stack**: set the control-plane stack's `PolarSecretArn` to the secret's full ARN (with its 6-character
   suffix), once a control plane with this template is deployed. Like `GoogleOAuthSecretArn`, it changes the execution
   role's policy, so an admin makes the change set by hand with the admin service role: follow
   [Google sign-in, step 3](google-sign-in.md#setting-it-up) with `PolarSecretArn` in place of `GoogleOAuthSecretArn`
   and `--change-set-name admin-polar`. Expect exactly `CpExecutionRole` (Modify), `CpTaskDefinition` (Modify,
   replaced) and `CpService` (Modify).

   ECS injects the whole secret as `EASIER_POLAR`. The control plane logs `billing is on (Polar sandbox, monthly and
   yearly)` at startup, and refuses to start if the value is malformed (the message never includes the secret).

**Local development:** `EASIER_POLAR='{"server":"sandbox",…}' WEB_ORIGIN=http://localhost:3000 bun run --cwd
apps/control-plane dev`, with the sandbox webhook pointed at an HTTPS tunnel to `localhost:4000` (Polar doesn't
follow redirects).

- **Tunnel only the webhook's path.** The dev control plane signs anyone in (`EASIER_DEV_AUTH`), returns magic links
  in its responses (`EASIER_DEV_MODE`) and builds in-process: a tunnel to all of `:4000` puts that on the internet.
  With Tailscale, on a port nothing else serves (Funnel is per port, not per path):
  `tailscale funnel --bg --https=8443 --set-path=/v1/billing/polar/webhook http://127.0.0.1:4000/v1/billing/polar/webhook`,
  then `tailscale funnel --https=8443 off` when done. Polar's endpoint URL is that path on the tunnel, exactly (no
  trailing slash).
- **`WEB_ORIGIN`** is the dashboard's origin, port included (`http://localhost:3010` if Vite runs there): checkout
  sends people back to it, and the API accepts the dashboard's requests from it only.
- **A browser on another machine** (the dev box reached over SSH or a remote editor) needs both ports forwarded: the
  dashboard's, and `4000`, because the dashboard calls `http://localhost:4000` and magic links point there.
- **Check the deliveries** in Polar (the endpoint → deliveries): a 404 with `billing_off` means the URL is another
  control plane (e.g. `api.easier.sh`) where billing is off; a 403 also logs `[billing] webhook … refused (403)` here.
  Fix the URL or secret, then **Redeliver** the failed `subscription.*` deliveries.

## Release order

1. **Deploy the control plane with this change** (billing still off). The migration adds the billing columns and
   tables and grandfathers every app that is always on at that moment. From then on Free accounts can't turn on new
   always-on apps (`always_on_apps` 0) and Pro has no subscribers yet. Nothing else changes for anyone.
   **The rolling-deploy window:** while ECS replaces the tasks, old tasks (without the limit) still serve requests
   after the new one ran the migration, so an app turned always on through an old task in those minutes is on but
   not grandfathered. The next downgrade check turns it off. After the deployment, list them with
   `SELECT id, owner_user_id FROM apps WHERE always_on = 1 AND always_on_grandfathered = 0 AND state != 'deleted'`
   and decide case by case (grandfather by hand, or let it be).
2. **Sandbox on the hosted environment** (steps 1–6 with sandbox values). Everyone on Free now sees **Upgrade to Pro**
   (to the sandbox checkout, where only test cards work), so do this before announcing pricing, and keep it short.
   Run the checks below.
3. **Production**: repeat steps 1–4 in Polar's production organization, put the production values in the **same**
   secret (`aws secretsmanager put-secret-value`, `"server": "production"`), and force a new deployment of the control
   plane service (ECS reads secrets when a task starts). Delete the sandbox webhook endpoint.
4. Ship the landing page's pricing (a separate change).

**Turning billing off:** clear `PolarSecretArn` (the same hand-made change set). Accounts keep their stored plan,
including Pro, and nothing moves them back to Free while billing is off: turn it back on (the reconcile catches up
within the hour) or set plans with `scripts/ops/quota.ts`.

## Testing in the sandbox

With an account of your own (not an operator's `internal` one: billing leaves those alone):

| Check | How | Expect |
| --- | --- | --- |
| Subscribe | Settings → Upgrade to Pro; card `4242 4242 4242 4242`, any future date and CVC | Back on Settings, Pro within seconds; `easier whoami` says `Plan: Pro (monthly, renews …)` |
| Upgrade to yearly | Manage billing → change plan (if the yearly product exists) | `Billed yearly`; still Pro |
| Cancel | Manage billing → cancel | `Canceled: Pro ends on …`; still Pro until then |
| End now | Polar dashboard → the subscription → Revoke | `Your subscription ended. Pro limits stay until …` (7 days) |
| Replay | Polar dashboard → Webhooks → a delivery → Redeliver | 200 `{"outcome":"duplicate"}`; nothing changes |
| Drift | Pause the webhook endpoint, change something in Polar, run `bun scripts/ops/billing.ts --reconcile` (or wait for the hour) | The change shows up |

Failed payments are hard to trigger in the sandbox (they need a renewal on a card that then declines, e.g.
`4000 0000 0000 0341`); the fake-Polar tests cover them (`apps/control-plane/src/billing.cases.ts`, on SQLite and
Postgres): subscribe, upgrade, cancel, downgrade after the grace period, failed payment and recovery, replays,
out-of-order (to the microsecond) and concurrent deliveries, trialing and unpaid subscriptions, several at once, a
stale `past_due_at` after a recovery (an unpaid update a second after the next failure, repeated ended updates, a
subscription first seen ended), two first deliveries of one subscription naming different accounts at once, the owner
changing while the accounts are locked (Postgres), two paid subscriptions on one account, the portal for an incomplete
subscription, a subscription moving to another account, legacy products, checkout refused
while a subscription is open, unknown customers, operator plans, the reconcile fixing drift (paging through Polar's
list, stopping at 404s) and its hourly claim.

## Support and operations

```bash
bun scripts/ops/billing.ts --account alice@acme.com   # plan, status, grace, and each subscription as recorded
bun scripts/ops/billing.ts --reconcile                 # apply Polar's subscriptions now (needs EASIER_POLAR)
bun scripts/ops/quota.ts --account alice@acme.com      # usage against the plan's limits
```

In production run them as one-off tasks of the control plane's task definition (it has `DATABASE_URL` and
`EASIER_POLAR`), e.g. with the `ops` helper from [Data-plane tokens](dataplane-tokens.md).

- **"I paid but I'm still on Free."** `--account`: no subscription recorded means the webhook didn't reach us. Check
  the endpoint's deliveries in Polar (a 403 is a wrong `webhook_secret`, also logged by the control plane as
  `[billing] webhook <id>: refused (403), …`; a 404 means billing is off on that control plane), then `--reconcile`. A delivery with outcome `unknown_customer` in `billing_events` (and an error line
  `[billing] … Polar customer cus_… matches no account`) is a subscription bought without our external id (not
  through our checkout); it isn't recorded. Link it by setting that customer's external id to the user id in Polar,
  then `--reconcile`.
- **Two Pro subscriptions on one account** (two checkouts both went through, e.g. in two tabs, before the first
  webhook arrived): the account is Pro once, but Polar charges both. Every derivation logs an error,
  `[billing] account usr_… has 2 paid Pro subscriptions (sub_…, sub_…): refund and revoke all but one in Polar`.
  Keep the older one; refund the newer one's order and revoke that subscription in Polar. Its webhook leaves the
  account on Pro through the one kept.
- **Pro that pays nothing, or forever discounted.** Billing grants Pro for any active subscription of the Pro
  products, whatever it charges. When a new state of one is recorded that charges 0 (a product with a 0 price in some
  currency, a 100% code) or carries a `forever` discount, the control plane logs
  `[billing] …: Pro subscription sub_… (account usr_…, Polar customer …) pays 0 USD | has a forever discount CODE: check
  its price and discount codes in Polar`, once per state (replays and the reconcile don't repeat it). If it wasn't a
  deliberate comp, fix the product's prices or deactivate the code in Polar; the subscriptions already made keep
  their price there (refund and revoke them, or let them be). Before taking payments, check every product has a
  price above 0 in **each** of its currencies: Polar shows a buyer their local currency when the product has a price
  in it.
- **A subscription Polar answers 404 for** (a tombstone: `[billing] reconcile: Polar answers 404 for subscription
  sub_…`, `polar_gone_at` set): nothing about it changes any more, so **the account keeps the plan it gives** (Pro,
  if it was active) until an operator clears it. First check it's really gone: look it up in the Polar organization
  of that environment (a sandbox subscription in a production database, or a deleted organization, also answers 404).
  If it is, end it in our records and derive the account again:

  ```bash
  ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); console.log(await sql`UPDATE billing_subscriptions SET status = ${"revoked"}, ended_at = ${Date.now()} WHERE id = ${"sub_…"} AND polar_gone_at > 0 RETURNING id, user_id`); process.exit(0)'
  bun scripts/ops/billing.ts --reconcile   # derives every billed account again: Free now (a revoked one gives nothing)
  ```

  For the usual 7 days of grace instead, set `status = 'canceled'` (the grace runs from `ended_at`). The plan change
  is audited by the reconcile (`account.plan.changed`, actor `billing@polar`); note the reason in the support ticket.
  A later webhook of that subscription replaces the row (a newer state) and clears `polar_gone_at`.
- **Refunds** are made in Polar (Orders → Refund). A refund doesn't end the subscription: revoke it in Polar too if Pro
  should end (then the 7-day grace applies, as for any end).
- **Chargebacks and disputes** are Polar's (merchant of record); a revoked subscription arrives as a webhook.
- **Comping an account** (a workshop, a partner): don't create a fake subscription. Raise single limits with
  `scripts/ops/quota.ts --set`, or move the account to an operator plan (`--plan internal`), which billing leaves
  alone. An operator-set `pro` without a subscription is **not** reverted by the reconcile (it only derives accounts
  with a recorded subscription); a webhook of a subscription of that account would derive it.
- **A disabled endpoint**: Polar disables an endpoint after 10 failed deliveries in a row and emails the organization.
  Fix the cause, re-enable it in Polar; the hourly reconcile already applied what was missed.
- **Rotating** the access token or webhook secret: create the new one in Polar, put it in the secret, force a new
  deployment, then delete the old one in Polar. A webhook delivered between the two fails verification (403) and is
  retried by Polar.
