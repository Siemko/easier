import { AwsReconciler, AwsReconcilerLive } from "@easier/aws-reconciler";
import { Effect } from "effect";
import { optionalString, readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import { isValidAppDomain } from "../store/apps.ts";

function buildCfnQuickLaunchUrl(env: {
  slug: string;
  aws_region: string;
  external_id: string;
  app_domain: string;
  default_runtime: string;
}): string {
  const templateUrl =
    process.env["EASIER_BYOC_TEMPLATE_URL"] ??
    "https://raw.githubusercontent.com/Siemko/easier/main/infra/byoc/cloudformation/easier-dataplane.yaml";
  const cpAccountId = process.env["EASIER_CP_ACCOUNT_ID"] ?? "378529104742";
  const q = new URLSearchParams({
    templateURL: templateUrl,
    stackName: `easier-${env.slug}`,
    param_EnvId: env.slug,
    param_ControlPlaneAccountId: cpAccountId,
    param_ExternalId: env.external_id,
    param_AppDomain: env.app_domain,
    param_DefaultRuntime: env.default_runtime,
  });
  return `https://${env.aws_region}.console.aws.amazon.com/cloudformation/home?region=${encodeURIComponent(env.aws_region)}#/stacks/quickcreate?${q.toString()}`;
}

/** Hosted + BYOC environments (for the CLI, the web BYOC wizard and MCP agents). */
export function registerEnvironmentRoutes(router: AppRouter, { store }: AppContext): void {
  router.get("/v1/environments", "session", async ({ session }) => {
    const byocEnvs = (await store.environments.listForOwner(session.user.id)).map((e) => ({
      id: e.id,
      slug: e.slug,
      ownership: e.ownership,
      aws_account_id: e.aws_account_id,
      aws_region: e.aws_region,
      role_arn: e.role_arn,
      data_bucket: e.data_bucket,
      app_domain: e.app_domain,
      default_runtime: e.default_runtime,
      status: e.status,
      last_verified_at: e.last_verified_at,
      // Never expose external_id to agents
      ...(session.actorType === "human"
        ? { external_id: e.external_id, cfn_launch_url: buildCfnQuickLaunchUrl(e) }
        : {}),
    }));

    return jsonResponse({
      environments: [
        {
          id: "hosted-eu",
          slug: "easier-cloud-eu",
          ownership: "hosted",
          aws_region: process.env["AWS_REGION"] ?? "eu-west-1",
          app_domain: await store.apps.appDomainFor(store.defaultEnvId),
          default_runtime: "auto",
          egress_preset: "lite-proxy",
          status: "healthy",
          policy: {
            default_visibility: "restricted",
            allow_public_links: true,
            require_human_approval_for_agent_share: true,
            per_app_hard_limit_usd: 25,
          },
          connectors: [],
        },
        ...byocEnvs,
      ],
    });
  });

  router.post("/v1/environments", "session", async ({ req, session }) => {
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_create_environments" }, 403);
    const body = await readJson<{ slug: string; aws_region: string; app_domain: string; default_runtime: string }>(req);
    const slug = optionalString(body?.slug);
    const appDomain = optionalString(body?.app_domain);
    if (!slug || !appDomain) return jsonResponse({ error: "slug and app_domain required" }, 400);
    if (!isValidAppDomain(appDomain.trim().toLowerCase())) {
      return jsonResponse({ error: "invalid_app_domain", message: "app_domain must be a lowercase DNS name" }, 400);
    }
    const created = await store.environments.createByoc(session.user.id, {
      slug,
      aws_region: optionalString(body?.aws_region) ?? "eu-west-1",
      app_domain: appDomain.trim().toLowerCase(),
      default_runtime: optionalString(body?.default_runtime) ?? "auto",
    });
    return jsonResponse({ environment: { ...created, cfn_launch_url: buildCfnQuickLaunchUrl(created) } }, 201);
  });

  router.post("/v1/environments/:envId/verify", "session", async ({ req, params, session }) => {
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_verify_environments" }, 403);
    const env = await store.environments.get(params["envId"]!);
    if (!env || env.owner_user_id !== session.user.id) return jsonResponse({ error: "environment_not_found" }, 404);
    const body = await readJson<{ role_arn: string; data_bucket: string; aws_account_id: string }>(req);
    if (typeof body?.role_arn !== "string" || !body.role_arn) return jsonResponse({ error: "role_arn required" }, 400);
    const roleArn = body.role_arn.trim();
    const accountMatch = body.role_arn.match(/^arn:aws:iam::(\d{12}):role\//);
    const accountId = optionalString(body.aws_account_id)?.trim() || accountMatch?.[1] || "";

    const verifyProgram = Effect.gen(function* () {
      const rec = yield* AwsReconciler;
      return yield* rec.verifyEnvironmentRole({
        accountId,
        region: env.aws_region,
        roleArn,
        externalId: env.external_id,
      });
    }).pipe(Effect.provide(AwsReconcilerLive));

    try {
      const res = await Effect.runPromise(verifyProgram);
      const updated = await store.environments.markVerified(env.id, {
        role_arn: roleArn,
        data_bucket: optionalString(body.data_bucket)?.trim() ?? "",
        aws_account_id: accountId,
      });
      return jsonResponse({ verified: true, assumed_role_arn: res.assumedRoleArn, environment: updated });
    } catch (err) {
      return jsonResponse(
        { verified: false, error: "sts_assume_role_failed", message: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  router.delete("/v1/environments/:envId", "session", async ({ params, session }) => {
    if (session.actorType === "agent") return jsonResponse({ error: "forbidden" }, 403);
    await store.environments.delete(params["envId"]!, session.user.id);
    return jsonResponse({ ok: true });
  });
}
