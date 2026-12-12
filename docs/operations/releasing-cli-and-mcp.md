# Releasing the CLI and MCP server

The CLI (`apps/cli`, npm `easier-sh`, command `easier`) and the MCP server (`apps/mcp`, npm `easier-sh-mcp`, command
`easier-mcp`) are released by the `Release` workflow (`.github/workflows/release-npm.yml`) through npm **trusted
publishing**: npm accepts publishes from that workflow file of this repository, in the `npm` environment (GitHub OIDC),
and no npm token exists anywhere. Each package is one self-contained file (`bun build`, workspace packages bundled in)
and has no runtime dependencies; it needs Node.js 20+.

**Once, first: the `npm` environment.** The trusted publishers name it, and a job naming an environment that doesn't
exist would create it unprotected, so the workflow refuses to publish until it exists with exactly the tag rules
`cli-v*` and `mcp-v*` (a dry run only warns). Create it with you as required reviewer (on a private repository GitHub
may refuse required reviewers on your plan: then add the reviewer right after the repository goes public):

```bash
gh api -X PUT repos/Siemko/easier/environments/npm --input - <<EOF
{"reviewers": [{"type": "User", "id": $(gh api user --jq .id)}],
 "deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
EOF
gh api -X POST repos/Siemko/easier/environments/npm/deployment-branch-policies -f name='cli-v*' -f type=tag
gh api -X POST repos/Siemko/easier/environments/npm/deployment-branch-policies -f name='mcp-v*' -f type=tag
```

**Once per package, right before its first tagged release: the trusted publisher.** On npmjs.com, package → Settings
→ Trusted publishing → GitHub Actions: organization or user `Siemko`, repository `easier`, workflow filename
`release-npm.yml`, environment `npm`, and tick **npm publish** (configurations made since September 2026 otherwise
allow only staged publishing). Or, with npm ≥ 11.15 and 2FA:
`npm trust github easier-sh --repo Siemko/easier --file release-npm.yml --env npm --allow-publish` (and the same for
`easier-sh-mcp`). **A new configuration expires if no publish uses it within 2 days**: configure it right before
tagging; an expired one has to be deleted and created again. Renaming the workflow file or the environment breaks
publishing until the trusted publisher is changed too.

**Each release:**

1. Bump `version` in the package's `package.json` and add a `CHANGELOG.md` entry; merge to main. Optionally rehearse:
   `gh workflow run release-npm.yml --ref main -f package=cli` (a dry run: it builds and tests the tarball and uploads
   it as an artifact; it works while the repository is private).
2. Once CI is green on that commit of main, tag it and push the tag: `cli-vX.Y.Z` or `mcp-vX.Y.Z` (it must match the
   `package.json` version). Tag the last commit of a push: CI runs only for a push's head commit, so an earlier commit
   of the same push has no CI run to check. A newer push to main cancels CI still running for an older commit
   (`cancel-in-progress`); to release that commit, re-run its CI (`gh run rerun <id>`) and wait for it to pass:

   ```bash
   git tag -a cli-v0.1.1 -m "easier-sh 0.1.1" <main sha> && git push origin cli-v0.1.1
   git tag -a mcp-v0.1.1 -m "easier-sh-mcp 0.1.1" <main sha> && git push origin mcp-v0.1.1
   ```

3. The workflow checks the tag (version, commit on main), that CI (`ci.yml`, its run for the push to main) passed on
   that exact commit (a tag pushed while CI still runs stops there: re-run the release on the tag once CI is green, as
   below; a dry run only warns), and the `npm` environment, typechecks and tests the package with its workspace
   dependencies, packs it, installs the tarball into an empty project on Node 20 and 24 and runs it
   (`npx easier-sh version`; an MCP handshake for the server), then publishes that exact tarball from the `npm`
   environment (after your approval), with provenance once the repository is public. It then installs the published
   version from the registry and runs it again, and from a public repository checks its registry signature and
   provenance (`npm audit signatures`). A CLI tag also builds the standalone binaries and creates the GitHub release
   that `install.sh` / `install.ps1` download (`releases/latest`; MCP tags create no release, so latest stays the CLI;
   both installers refuse a binary without a matching `SHA256SUMS` entry). A version already on npm is skipped, so a
   failed run can be retried: `gh workflow run release-npm.yml --ref cli-v0.1.1`.

   A retry runs the workflow file of the tagged commit. If the workflow itself was broken and nothing was published
   (`npm view <package>@<version> version` prints nothing, and there is no GitHub release), make sure no run of the old
   tag is still in progress (`gh run list --workflow release-npm.yml`), fix it on main, wait for green CI on that
   commit, then move the tag there (only admins may: the tag ruleset); the push starts a new run: `git tag -fa
   cli-v0.1.1 -m "easier-sh 0.1.1" <new main sha> && git push --force origin cli-v0.1.1`. Never move a tag whose version
   is already on npm. If the trusted publisher was created more than 2 days ago and never used, create it again first.

**After the first trusted publish of each package:** on npmjs.com, package → Settings → Publishing access → "Require
two-factor authentication and disallow tokens" (trusted publishing keeps working); then `npm token list` on the
`siemko` account and revoke every token nothing needs any more (e.g. the one 0.1.0 was published with).
