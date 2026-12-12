# Revoking credentials in an incident

`scripts/ops/revoke-tokens.ts` signs one user, or everyone, out everywhere through the same path as the API
(`session_ver` bump, browser/app sessions and CLI tokens revoked, `user.revoked` to the IAPs), agent tokens too with
`--agent-tokens`, and records each user's revocation in the audit log with the operator and reason. Service
accounts' configured credentials are not touched (rotate those by generation). Run it as a one-off task of the
control plane's task definition (it has `DATABASE_URL`), like the other `scripts/ops` tools:

```bash
bun scripts/ops/revoke-tokens.ts --user alice@acme.com --operator you@example.com --reason "laptop stolen"
bun scripts/ops/revoke-tokens.ts --all --confirm-all --agent-tokens --operator you@example.com --reason "…" --dry-run
```
