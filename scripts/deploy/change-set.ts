// Pure parts of scripts/deploy/cfn-update.ts: the parameters a CI change set passes, and the review that decides
// whether CI may execute it. The review fails closed: anything it can't classify is refused.

export const STATEFUL_TYPES: ReadonlySet<string> = new Set([
  "AWS::RDS::DBCluster",
  "AWS::RDS::DBInstance",
  "AWS::S3::Bucket",
  "AWS::EFS::FileSystem",
  "AWS::KMS::Key",
  "AWS::ECR::Repository",
  "AWS::SecretsManager::Secret",
  "AWS::ServiceDiscovery::PrivateDnsNamespace",
  "AWS::EC2::VPC",
  "AWS::ElasticLoadBalancingV2::LoadBalancer",
]);

// The CI service role has no IAM write permissions at all (infra/ops/easier-ops.yaml).
export const IAM_REFUSAL =
  "IAM changes need an admin deploy with the admin service role (--role-arn …/easier-hosted-dev-cfn-admin)";

// A hosted control plane may serve its API through a rule on the IAP's HTTPS listener (SharedAlbListenerArn): a new
// listener wouldn't have the rule, so replacing or removing one would take the API down (docs/operations/load-balancer.md).
export const LISTENER_REFUSAL =
  "a control plane may serve its API through a rule on it (SharedAlbListenerArn); an admin has to move the API first";
const LISTENER_TYPE = "AWS::ElasticLoadBalancingV2::Listener";

// The RDS master password's secret: any update (even in place, e.g. of GenerateSecretString) can publish a new
// password the instance never gets, and new tasks would be refused. Changing it is a manual rotation
// (docs/operations/database.md); CI may only create it.
export const DB_SECRET_REFUSAL =
  "the database password's secret changes only by an admin's rotation (docs/operations/database.md)";
const DB_SECRET_ID = "CpDbMasterSecret";

const KNOWN_ACTIONS = new Set(["Add", "Modify", "Remove"]);
const KNOWN_REPLACEMENTS = new Set(["True", "False", "Conditional"]);

export type Parameter = { ParameterKey: string; ParameterValue?: string; UsePreviousValue?: boolean };

/**
 * Every parameter of the new template that the stack already has keeps its previous value unless `sets` overrides it;
 * parameters new to the template are left out (their default applies, or CloudFormation rejects the change set).
 */
export function buildParameters(
  templateKeys: readonly string[],
  previousKeys: ReadonlySet<string>,
  sets: ReadonlyMap<string, string>,
): Parameter[] {
  const known = new Set(templateKeys);
  for (const key of sets.keys()) {
    if (!known.has(key)) throw new Error(`the template has no parameter ${key}`);
  }
  return templateKeys.flatMap((key): Parameter[] => {
    const value = sets.get(key);
    if (value !== undefined) return [{ ParameterKey: key, ParameterValue: value }];
    if (previousKeys.has(key)) return [{ ParameterKey: key, UsePreviousValue: true }];
    return [];
  });
}

export type ChangeRow = { action: string; logicalId: string; type: string; replacement: string };
export type Review = { rows: ChangeRow[]; refusals: string[] };

/** Classifies DescribeChangeSet's `Changes`; `refusals` non-empty means CI must not execute the change set. */
export function reviewChanges(changes: unknown): Review {
  const rows: ChangeRow[] = [];
  const refusals: string[] = [];
  if (!Array.isArray(changes)) return { rows, refusals: ["the change set's changes are not a list"] };
  changes.forEach((change: unknown, i) => {
    const c = (change ?? {}) as { Type?: unknown; ResourceChange?: Record<string, unknown> };
    const rc = c.ResourceChange;
    if (c.Type !== "Resource" || !rc || typeof rc !== "object") {
      refusals.push(`change #${i + 1} is not a resource change (${JSON.stringify(c.Type ?? null)})`);
      return;
    }
    const row: ChangeRow = {
      action: typeof rc["Action"] === "string" ? rc["Action"] : "",
      logicalId: typeof rc["LogicalResourceId"] === "string" ? rc["LogicalResourceId"] : "",
      type: typeof rc["ResourceType"] === "string" ? rc["ResourceType"] : "",
      replacement: typeof rc["Replacement"] === "string" ? rc["Replacement"] : "",
    };
    rows.push(row);
    const name = row.logicalId || `change #${i + 1}`;
    if (!row.logicalId || !row.type) {
      refusals.push(`${name}: no resource id or type`);
    } else if (row.type.startsWith("AWS::IAM::")) {
      refusals.push(`${name} (${row.type}): ${IAM_REFUSAL}`);
    } else if (!KNOWN_ACTIONS.has(row.action)) {
      refusals.push(`${name}: unknown action ${JSON.stringify(row.action)}`);
    } else if (row.action === "Modify" && !KNOWN_REPLACEMENTS.has(row.replacement)) {
      refusals.push(`${name}: unknown replacement ${JSON.stringify(row.replacement)}`);
    } else if (row.logicalId === DB_SECRET_ID && row.action !== "Add") {
      refusals.push(`${name} (${row.type}): ${row.action === "Remove" ? "would be removed" : "would change"}; ${DB_SECRET_REFUSAL}`);
    } else if (STATEFUL_TYPES.has(row.type) && row.action === "Remove") {
      refusals.push(`${name} (${row.type}) would be removed`);
    } else if (STATEFUL_TYPES.has(row.type) && row.action === "Modify" && row.replacement !== "False") {
      refusals.push(`${name} (${row.type}) would be replaced (Replacement=${row.replacement})`);
    } else if (row.type === LISTENER_TYPE && row.action === "Remove") {
      refusals.push(`${name} (${row.type}) would be removed: ${LISTENER_REFUSAL}`);
    } else if (row.type === LISTENER_TYPE && row.action === "Modify" && row.replacement !== "False") {
      refusals.push(`${name} (${row.type}) would be replaced (Replacement=${row.replacement}): ${LISTENER_REFUSAL}`);
    }
  });
  return { rows, refusals };
}

const NO_CHANGES = /didn't contain changes|No updates are to be performed/i;

/** A FAILED change set that only says there was nothing to do. */
export function isEmptyChangeSet(statusReason: string): boolean {
  return NO_CHANGES.test(statusReason);
}
