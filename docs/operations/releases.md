# Roll-forward-only releases

A release whose database migration the previous image can't run against, like the token-hashing release (item 6:
the old code looks tokens up in plaintext) can't be rolled back below itself: never `reuse_images` to an older
`cp_version`. If its new task fails, CloudFormation still rolls the stack back to the previous task definition
(whether or not the ECS circuit breaker's own rollback is on, which `CircuitBreakerRollback` controls), and then
**authentication is down until a fixed version is deployed** (dashboard, CLI and agent calls and new app sign-ins fail;
apps that are already signed in keep serving). The safety net is a database snapshot and a quick fix-forward (a CI
build and deploy takes about 20 minutes), not the rollback switch. For such a release:

1. Push the commit to main and wait for CI. Vercel deploys the dashboard on push: check that dashboard sign-in still
   works against the old control plane before going on (the new dashboard is written to work with it).
2. Snapshot the database and wait for it. On RDS (`DatabaseEngine=rds`, the instance `easier-hosted-dev-cp-db`;
   see [Control-plane database](database.md)):

   ```bash
   SNAP="easier-hosted-dev-cp-db-pre-$(date -u +%Y%m%d%H%M)"
   aws rds create-db-snapshot --profile private --region eu-west-1 --db-instance-identifier easier-hosted-dev-cp-db --db-snapshot-identifier "$SNAP"
   aws rds wait db-snapshot-available --profile private --region eu-west-1 --db-snapshot-identifier "$SNAP"
   ```

   On Aurora (the cluster `easier-hosted-dev-cp-pg`):

   ```bash
   SNAP="easier-hosted-dev-cp-pg-pre-$(date -u +%Y%m%d%H%M)"
   aws rds create-db-cluster-snapshot --profile private --region eu-west-1  --db-cluster-identifier easier-hosted-dev-cp-pg --db-cluster-snapshot-identifier "$SNAP"
   aws rds wait db-cluster-snapshot-available --profile private --region eu-west-1 --db-cluster-snapshot-identifier "$SNAP"
   ```

3. At a quiet moment, deploy the control plane: `gh workflow run deploy.yml -f component=cp -f cp_version=<next>`,
   where `<next>` is the next unused patch version (see the `cp-v*` tags in the platform repository). Expect a short
   window of 5xx on authenticated requests while the old task drains (it can't read the migrated tokens); the new task
   migrates at startup.
4. Verify: the run's rollout check and smoke test pass; a fresh magic-link sign-in lands on the dashboard with no
   token in the URL; an existing CLI token still works (`easier apps`) and `easier tokens list` shows expiries; an MCP
   agent call works; an app sign-in through the IAP works end to end (auth codes are bound to `session_ver`); a legacy
   dashboard token is exchanged once and only once. If the new image fails, fix forward with a new version; restoring
   the snapshot together with the old image is the last resort (tokens issued since are lost).
5. Once the release is verified, delete the snapshot.
