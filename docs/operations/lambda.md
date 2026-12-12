# Server apps on AWS Lambda

With `DynamicRuntime=lambda` on the control-plane stack, stateless server apps are built by the data plane's
CodeBuild project and run on Lambda (`apps/control-plane/src/lambda-runtime.ts`); apps using SQLite run on ECS with
`ContainerRuntime=ecs` ([SQLite apps on ECS Fargate + EFS](containers.md)) and are refused (422) otherwise. A deploy answers 202 while the release builds; the previous release keeps serving. Each
rollout publishes an immutable Lambda version and the IAP invokes exactly the version ARN in the app's route, so
nothing served changes until the activation transaction commits (which also writes the IAP sync events). Rollbacks to
a server release switch to its version instantly; config/secret changes publish a new version.

Who may deploy server apps is `DynamicRuntimeAllowlist` (comma-separated app-owner emails, or `*` for everyone; empty
means nobody and is rejected by the stack while `DynamicRuntime=lambda`). A failed build's status carries the last ~50
lines of its CodeBuild log (`build.log_tail`, the app's secrets redacted before any truncation, at most 8 KB; an empty
log is read once more on a later pass, for CloudWatch delivery lag). Only the app's editors see it; the dashboard
renders it as text and the CLI strips terminal escape sequences. A rollout that keeps hitting concurrent changes to
the function backs off (10 s, 20 s, 40 s, 80 s) and fails the build after 5 attempts; config syncs retry with backoff
capped at 10 minutes.

Images live in three ECR repositories of the data plane:

- `easier-<env>/apps` (output `EcrRepositoryUri`): app images only. The builder may push there but not read; Lambda
  and the control-plane role read them.
- `easier-<env>/runtime-shim` (output `RuntimeShimRepositoryUri`): the runtime shim only, the one image of the
  account a build may pull.
- `easier-<env>/platform` (output `PlatformRepositoryUri`): the control-plane and IAP images, pulled by the ECS task
  execution roles; builds can't read them. `ControlPlaneImageUri` / `IapImageUri` only accept images from a
  `.../platform` repository (or public.ecr.aws / ghcr.io), never from `apps`.

Every app image is wrapped by the runtime shim (`services/runtime-shim`), which starts the app and redacts the values
of the variables listed in `EASIER_REDACT_KEYS` (set by the control plane to the app's secret keys) from its logs.
The builder copies the shim from `<runtime-shim repo>:runtime-shim-<version>`, which must be published before builds
run, and again whenever the shim changes (bump the version; tags are immutable). The version is the control-plane
stack's `RuntimeShimVersion` (passed to every build and recorded on it) or, when that is empty, the data-plane stack's
`RuntimeShimVersion`:

```bash
REGISTRY=378529104742.dkr.ecr.eu-west-1.amazonaws.com
SHIM=$REGISTRY/easier-hosted-dev/runtime-shim
PLATFORM=$REGISTRY/easier-hosted-dev/platform
aws ecr get-login-password --profile private --region eu-west-1 | docker login --username AWS --password-stdin "$REGISTRY"
docker buildx build --platform linux/arm64 -t "$SHIM:runtime-shim-0.2.0" --push services/runtime-shim
docker buildx build --platform linux/arm64 -f apps/control-plane/Dockerfile -t "$PLATFORM:cp-<tag>" --push .
docker buildx build --platform linux/arm64 -f services/iap/Dockerfile -t "$PLATFORM:iap-<tag>" --push services/iap
```

Before building, the builder drops traffic from build containers to the CodeBuild credentials endpoint
(`169.254.170.2`) and the instance metadata service (`169.254.169.254`, and `fd00:ec2::254` via `ip6tables` when IPv6
is enabled) in iptables `FORWARD`/`DOCKER-USER`, verifies the rules exist, and runs a self-test container on the
bridge network: the build fails if either endpoint returns any HTTP response. The CodeBuild agent itself keeps access.
`docker build` never gets `--network host` / `--allow network.host`, so BuildKit refuses `RUN --network=host`. To
check it end to end in an environment, deploy a server app with this `Dockerfile`; the build must succeed (it fails if
either endpoint answers):

```dockerfile
FROM public.ecr.aws/docker/library/alpine:3.21
RUN apk add --no-cache curl
RUN if curl -s -m 5 -o /dev/null -w '%{http_code}' http://169.254.170.2/ | grep -qv '^000$'; then echo "credentials endpoint reachable" && exit 1; fi
RUN if curl -s -m 5 -o /dev/null -w '%{http_code}' http://169.254.169.254/latest/meta-data/ | grep -qv '^000$'; then echo "IMDS reachable" && exit 1; fi
COPY server.js /app/server.js
CMD ["sh", "-c", "echo up; sleep 3600"]
```

Enabling it: store the data-plane stack's ExternalId as a plain-string secret (e.g. `easier/hosted-dev/env-external-id`),
update the data-plane stack, publish the shim image, then update the control-plane stack with `DynamicRuntime=lambda`,
`EnvExternalIdSecretArn=<full secret ARN>` and `DynamicRuntimeAllowlist`. `DynamicRuntime=disabled` turns it off.

Follow-ups (known gaps):

- Secrets are Lambda environment variables: readable by anyone allowed `lambda:GetFunction*` in the account and
  limited to 4 KB in total. Move them to Secrets Manager, read by the function's role (the permissions boundary
  already allows `easier/<env>/apps/<app-id>/*`).
- No per-app reserved concurrency: one app can use the account's whole Lambda concurrency.
- Deleting an app leaves its function, versions, execution role and log group behind; old Lambda versions are never
  deleted (needs `lambda:DeleteFunction` on qualified ARNs and a keep-active-plus-last-N policy).
- ECR only expires untagged images; a control-plane GC should delete app images that back neither the live release
  nor the last N releases of each app.
- Builds share one CodeBuild project and role. Build containers can't reach the credentials endpoints, but a build
  that escaped its container could read other apps' source archives under `_staging/builds/` and push to the apps
  repository; isolate per build (per-build session policy or project).
