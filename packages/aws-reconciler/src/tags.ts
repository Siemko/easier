import { TagResourceCommand as TagLogsResourceCommand } from "@aws-sdk/client-cloudwatch-logs";
import { TagResourceCommand as TagEcsResourceCommand } from "@aws-sdk/client-ecs";
import { TagResourceCommand as TagEfsResourceCommand } from "@aws-sdk/client-efs";
import { TagRoleCommand } from "@aws-sdk/client-iam";
import { TagResourceCommand as TagLambdaResourceCommand } from "@aws-sdk/client-lambda";
import type { AwsApi } from "./containers.ts";

// ---------------------------------------------------------------------------------------------------------------
// Cost allocation tags (docs/operations/costs.md): which app, whose, which environment. Billing only: nothing
// authorizes on them (that is easier-app-id), and the environment role may add only these keys to existing resources.

export const COST_TAG_KEYS = ["easier:app", "easier:account", "easier:env"] as const;

export interface CostTags {
  readonly appId: string;
  /** The app owner's user id; never the email (tags end up in billing data and Cost Explorer). */
  readonly ownerUserId: string;
  readonly envId: string;
}

/** Characters every tagging API accepts; anything else becomes `_`. */
function tagValue(value: string): string {
  return value.replace(/[^\p{L}\p{N}\p{Z}_.:/=+\-@]/gu, "_").slice(0, 256);
}

/** The `easier:env` tag's value for an environment (the purge's delete grants check it: see `AppDataPurgePolicy`). */
export function envTagValue(envId: string): string {
  return tagValue(envId);
}

export function costTagMap(tags: CostTags): Record<string, string> {
  return {
    "easier:app": tagValue(tags.appId),
    "easier:account": tagValue(tags.ownerUserId),
    "easier:env": tagValue(tags.envId),
  };
}

/** What to tag; every target is optional. */
export interface TagAppResourcesInput {
  readonly tags: CostTags;
  /** Unqualified function ARN. */
  readonly lambdaFunctionArn?: string;
  /** Log group ARN, without the trailing `:*`. */
  readonly logGroupArn?: string;
  readonly roleNames?: readonly string[];
  /** ECS services (task definitions get the tags when registered; tasks inherit their service's). */
  readonly ecsResourceArns?: readonly string[];
  readonly accessPointId?: string;
  /** Called before every write; throwing stops the remaining ones (e.g. the caller's claim on the app ran out). */
  readonly beforeMutation?: () => Promise<void> | void;
  /** Cancels the call in flight (the caller's deadline). */
  readonly abortSignal?: AbortSignal;
}

export interface TagAppResourcesResult {
  readonly tagged: readonly string[];
  /** Resource and the AWS error, e.g. AccessDenied while the environment role predates the tagging permissions. */
  readonly failed: readonly { readonly resource: string; readonly error: string }[];
  /** Targets not attempted because `beforeMutation` stopped the run (with its reason). */
  readonly skipped: readonly string[];
  /** Targets that no longer exist (deleted outside Easier): nothing to tag, so done. */
  readonly missing: readonly string[];
  readonly stoppedBy?: string;
}

export interface TagClients {
  readonly lambda?: AwsApi;
  readonly logs?: AwsApi;
  readonly iam?: AwsApi;
  readonly ecs?: AwsApi;
  readonly efs?: AwsApi;
}

/**
 * The resource doesn't exist: Lambda's and Logs' ResourceNotFoundException, IAM's NoSuchEntity, EFS's
 * AccessPointNotFound, ECS's ServiceNotFoundException (and other *NotFound* names). Access errors never match.
 */
export function isNotFound(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name ?? "";
  return /NotFound|NoSuchEntity/.test(name);
}

/**
 * Adds the cost allocation tags to each target (TagResource only adds or overwrites these keys; other tags stay).
 * Best effort: each target independently, failures are returned rather than thrown. Once `beforeMutation` throws, or
 * the signal aborts, no further write is sent.
 */
export async function tagAppResourcesWith(
  clients: TagClients,
  input: TagAppResourcesInput,
): Promise<TagAppResourcesResult> {
  const map = costTagMap(input.tags);
  const list = Object.entries(map).map(([Key, Value]) => ({ Key, Value }));
  const tagged: string[] = [];
  const failed: { resource: string; error: string }[] = [];
  const skipped: string[] = [];
  const missing: string[] = [];
  let stoppedBy: string | undefined;
  const describe = (err: unknown) => {
    const name = (err as { name?: string } | null)?.name;
    const message = err instanceof Error ? err.message : String(err);
    return name && name !== "Error" ? `${name}: ${message}` : message;
  };
  const attempt = async (resource: string, client: AwsApi | undefined, command: unknown) => {
    if (!client) return;
    if (stoppedBy === undefined && input.abortSignal?.aborted) stoppedBy = "aborted";
    if (stoppedBy === undefined) {
      try {
        await input.beforeMutation?.();
      } catch (err) {
        stoppedBy = describe(err);
      }
    }
    if (stoppedBy !== undefined) {
      skipped.push(resource);
      return;
    }
    try {
      await client.send(command, input.abortSignal ? { abortSignal: input.abortSignal } : undefined);
      tagged.push(resource);
    } catch (err) {
      if (isNotFound(err)) missing.push(resource);
      else failed.push({ resource, error: describe(err) });
    }
  };
  if (input.lambdaFunctionArn) {
    await attempt(
      input.lambdaFunctionArn,
      clients.lambda,
      new TagLambdaResourceCommand({ Resource: input.lambdaFunctionArn, Tags: map }),
    );
  }
  if (input.logGroupArn) {
    await attempt(
      input.logGroupArn,
      clients.logs,
      new TagLogsResourceCommand({ resourceArn: input.logGroupArn, tags: map }),
    );
  }
  for (const roleName of input.roleNames ?? []) {
    await attempt(`role/${roleName}`, clients.iam, new TagRoleCommand({ RoleName: roleName, Tags: list }));
  }
  for (const arn of input.ecsResourceArns ?? []) {
    await attempt(
      arn,
      clients.ecs,
      new TagEcsResourceCommand({ resourceArn: arn, tags: list.map(({ Key, Value }) => ({ key: Key, value: Value })) }),
    );
  }
  if (input.accessPointId) {
    await attempt(
      input.accessPointId,
      clients.efs,
      new TagEfsResourceCommand({ ResourceId: input.accessPointId, Tags: list }),
    );
  }
  return { tagged, failed, skipped, missing, ...(stoppedBy !== undefined ? { stoppedBy } : {}) };
}
