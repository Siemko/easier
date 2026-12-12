# Production smoke test

`scripts/smoke.ts` checks production end to end, as the `smoke@smoke.invalid` service account:

1. `GET https://api.easier.sh/healthz` is ok (it also reports `iap_subscribers`, informational: the count is per task).
2. Checks the public app `easier-smoke`, and that its URL is on the app domain `GET /v1/meta` reports
   (`easierapps.online`; after an [app domain move](app-domain.md) this proves the app was moved), then deploys an
   `index.html` containing a fresh nonce.
3. Polls the app's URL, `https://easier-smoke.easierapps.online/` (up to 90s), until it serves the nonce, proving
   CP → S3 → sync stream → IAP → static serving. This is the authoritative check.
4. `GET https://easier-smoke.easierapps.online/healthz` answers as the IAP.

It runs from `.github/workflows/smoke.yml` every 30 minutes and on demand, and as the last job of every `Deploy` run
(both share the `production-smoke` concurrency group). On main, the scheduled runs alert the alerts topic on the first
failure and the first pass after it, but not while a Deploy runs, whose own smoke test alerts on every failure (see
[Deploys and alerts](deploys-and-alerts.md); `scripts/deploy/smoke-alert.ts`). A local run at the same time as a CI run can fail spuriously
(they overwrite each other's nonce). To run it locally:

```bash
EASIER_SMOKE_TOKEN=eas_… bun run smoke
# Against a local control plane (no IAP locally) started with the same token, e.g.
#   EASIER_SMOKE_CREDENTIAL='{"token":"eas_…","generation":1}' bun run --cwd apps/control-plane dev
EASIER_API_URL=http://localhost:4000 SMOKE_SKIP_IAP=1 EASIER_SMOKE_TOKEN=eas_… bun run smoke
```

The credential lives in AWS Secrets Manager (`easier/hosted-dev/smoke-token`, JSON
`{"token":"eas_…","generation":N}`); the GitHub Actions secret `EASIER_SMOKE_TOKEN` holds the token for the script.
The control plane reconciles the account at startup (`apps/control-plane/src/smoke-account.ts`): CloudFormation
parameter `SmokeTokenSecretArn` injects the whole secret as **one** value, `EASIER_SMOKE_CREDENTIAL`, so the token
and its generation always come from the same secret version. The configured token then becomes the account's
**only** credential, as an **agent** token (it can deploy its own apps but can't mint tokens, write secrets, delete
or rename apps, or widen sharing), and the public `easier-smoke` app is provisioned. The generation is a fence kept
in the `service_accounts` table: a task that starts late with an older secret can never restore a revoked token.
The `.invalid` domain can't receive mail (no magic-link sign-in) and gives the account an org of its own. The control
plane refuses to start only if the credential is malformed or the token belongs to another user; if someone else
owns the `easier-smoke` slug it logs a warning and the smoke test fails instead.

To rotate: generate a token (`eas_$(openssl rand -hex 24)`), update the existing secret's value with the new token
and **generation + 1**, update the GitHub secret, then redeploy the control plane (ECS resolves secrets at every task
start; the new task revokes the old token). To disable: clear `SmokeTokenSecretArn` and redeploy; every token is
revoked and the generation is kept, so re-enabling later needs a **higher** generation.
