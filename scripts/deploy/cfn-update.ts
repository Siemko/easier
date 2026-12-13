#!/usr/bin/env bun
// Updates a stack through a change set, as the Deploy workflow does. Every parameter the template shares with the
// stack keeps its previous value (UsePreviousValue, so no secret parameter is ever needed or printed) unless --set
// overrides it; parameters new to the template take their defaults. Refuses change sets that touch IAM, remove or
// replace a stateful resource or a load balancer listener, or that it can't classify (scripts/deploy/change-set.ts): those are an admin's call.
//
// Usage: bun scripts/deploy/cfn-update.ts --stack <name> --role-arn <arn> --template-url <https url>
//          [--set Key=Value]... [--timeout-minutes 60]
// For a rollback the workflow passes the stack's current template, re-uploaded to the artifact bucket. Admins (own
// credentials) may pass --use-previous-template instead of --template-url to change only parameters; the GitHub
// deploy role can't (its CreateChangeSet requires a template URL in the artifact bucket).
// Env: AWS credentials and AWS_REGION. Exits 0 once the stack is UPDATE_COMPLETE, or when nothing changed.
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildParameters, isEmptyChangeSet, reviewChanges } from "./change-set.ts";

const STABLE_STATUSES = new Set([
  "CREATE_COMPLETE",
  "UPDATE_COMPLETE",
  "UPDATE_ROLLBACK_COMPLETE",
  "IMPORT_COMPLETE",
  "IMPORT_ROLLBACK_COMPLETE",
]);
const POLL_MS = 15_000;
const CHANGE_SET_CREATION_TIMEOUT_MS = 10 * 60_000;

class DeployFailure extends Error {}

function parseArgs(argv: string[]) {
  const sets = new Map<string, string>();
  let stack = "";
  let templateUrl = "";
  let previousTemplate = false;
  let roleArn = "";
  let timeoutMinutes = 60;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--use-previous-template") {
      previousTemplate = true;
      continue;
    }
    const value = argv[++i];
    if (value === undefined) throw new DeployFailure(`${flag} needs a value`);
    if (flag === "--stack") stack = value;
    else if (flag === "--template-url") templateUrl = value;
    else if (flag === "--role-arn") roleArn = value;
    else if (flag === "--timeout-minutes") timeoutMinutes = Number(value);
    else if (flag === "--set") {
      const eq = value.indexOf("=");
      if (eq <= 0) throw new DeployFailure(`--set expects Key=Value, got ${value}`);
      sets.set(value.slice(0, eq), value.slice(eq + 1));
    } else throw new DeployFailure(`unknown argument ${flag}`);
  }
  if (!stack || !roleArn || previousTemplate === Boolean(templateUrl)) {
    throw new DeployFailure(
      "usage: cfn-update.ts --stack <name> --role-arn <arn> (--template-url <url> | --use-previous-template) [--set K=V]...",
    );
  }
  if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) throw new DeployFailure("bad --timeout-minutes");
  return { stack, templateUrl, previousTemplate, roleArn, sets, timeoutMinutes };
}

function aws(args: string[]): Record<string, unknown> {
  const p = Bun.spawnSync(["aws", ...args, "--output", "json"], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new DeployFailure(`aws ${args.slice(0, 2).join(" ")}: ${p.stderr.toString().trim()}`);
  const out = p.stdout.toString().trim();
  return out ? (JSON.parse(out) as Record<string, unknown>) : {};
}

type Stack = { StackStatus: string; Parameters?: { ParameterKey: string }[] };
type StackEvent = {
  Timestamp: string;
  LogicalResourceId: string;
  ResourceType: string;
  ResourceStatus: string;
  ResourceStatusReason?: string;
};

function describeStack(stack: string): Stack {
  const found = (aws(["cloudformation", "describe-stacks", "--stack-name", stack])["Stacks"] as Stack[] | undefined)?.[0];
  if (!found) throw new DeployFailure(`stack ${stack} not found`);
  return found;
}

function summary(markdown: string): void {
  const file = process.env["GITHUB_STEP_SUMMARY"];
  if (file) appendFileSync(file, `${markdown}\n`);
}

async function main(): Promise<void> {
  const { stack, templateUrl, previousTemplate, roleArn, sets, timeoutMinutes } = parseArgs(process.argv.slice(2));

  const current = describeStack(stack);
  if (!STABLE_STATUSES.has(current.StackStatus)) {
    throw new DeployFailure(`${stack} is ${current.StackStatus}; another update or a stuck rollback needs an admin first`);
  }
  const previousKeys = (current.Parameters ?? []).map((p) => p.ParameterKey);
  const templateKeys = previousTemplate
    ? previousKeys
    : ((aws(["cloudformation", "get-template-summary", "--template-url", templateUrl])["Parameters"] as
        | { ParameterKey: string }[]
        | undefined) ?? []).map((p) => p.ParameterKey);

  let parameters;
  try {
    parameters = buildParameters(templateKeys, new Set(previousKeys), sets);
  } catch (err) {
    throw new DeployFailure(err instanceof Error ? err.message : String(err));
  }
  const kept = parameters.filter((p) => p.UsePreviousValue).length;
  console.log(
    `${stack}: setting ${[...sets.keys()].join(", ") || "nothing"}; ${kept} parameter(s) keep their values`,
  );

  const paramsFile = join(mkdtempSync(join(tmpdir(), "cfn-update-")), "parameters.json");
  writeFileSync(paramsFile, JSON.stringify(parameters));

  // The deploy role may only create, execute and delete change sets named ci-*.
  const runId = process.env["GITHUB_RUN_ID"];
  const changeSetName = runId
    ? `ci-${runId}-${process.env["GITHUB_RUN_ATTEMPT"] ?? "1"}`
    : `manual-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}`;
  const description = `${process.env["GITHUB_REPOSITORY"] ?? "local"}@${(process.env["GITHUB_SHA"] ?? "").slice(0, 12)}`;
  aws([
    "cloudformation", "create-change-set",
    "--stack-name", stack,
    "--change-set-name", changeSetName,
    "--change-set-type", "UPDATE",
    ...(previousTemplate ? ["--use-previous-template"] : ["--template-url", templateUrl]),
    "--role-arn", roleArn,
    "--capabilities", "CAPABILITY_NAMED_IAM",
    "--parameters", `file://${paramsFile}`,
    "--description", description,
  ]);
  const ref = ["--stack-name", stack, "--change-set-name", changeSetName];

  let changeSet: Record<string, unknown>;
  const creationDeadline = Date.now() + CHANGE_SET_CREATION_TIMEOUT_MS;
  for (;;) {
    changeSet = aws(["cloudformation", "describe-change-set", ...ref]);
    const status = String(changeSet["Status"]);
    if (status === "CREATE_COMPLETE") break;
    if (status === "FAILED") {
      const reason = String(changeSet["StatusReason"] ?? "");
      if (isEmptyChangeSet(reason)) {
        aws(["cloudformation", "delete-change-set", ...ref]);
        console.log(`${stack}: no changes`);
        summary(`**${stack}**: no changes.`);
        return;
      }
      throw new DeployFailure(`change set failed: ${reason}`);
    }
    if (Date.now() > creationDeadline) {
      aws(["cloudformation", "delete-change-set", ...ref]);
      throw new DeployFailure(`change set still ${status} after ${CHANGE_SET_CREATION_TIMEOUT_MS / 60_000} minutes`);
    }
    await Bun.sleep(5_000);
  }

  const changes: unknown[] = [...((changeSet["Changes"] as unknown[] | undefined) ?? [])];
  for (let next = changeSet["NextToken"] as string | undefined; next; ) {
    const page = aws(["cloudformation", "describe-change-set", ...ref, "--next-token", next]);
    changes.push(...((page["Changes"] as unknown[] | undefined) ?? []));
    next = page["NextToken"] as string | undefined;
  }

  const { rows, refusals } = reviewChanges(changes);
  console.log(`${stack}: ${rows.length} resource change(s)`);
  for (const r of rows) {
    console.log(`  ${r.action} ${r.logicalId} (${r.type})${r.replacement && r.replacement !== "False" ? ` replacement=${r.replacement}` : ""}`);
  }
  summary(
    [
      `**${stack}** change set \`${changeSetName}\`:`,
      "",
      "| Action | Resource | Type | Replacement |",
      "| --- | --- | --- | --- |",
      ...rows.map((r) => `| ${r.action} | ${r.logicalId} | ${r.type} | ${r.replacement} |`),
      "",
    ].join("\n"),
  );
  if (refusals.length > 0) {
    aws(["cloudformation", "delete-change-set", ...ref]);
    throw new DeployFailure(`refusing this change set, an admin has to make it: ${refusals.join("; ")}`);
  }

  const started = Date.now();
  aws(["cloudformation", "execute-change-set", ...ref, "--no-disable-rollback"]);
  console.log(`${stack}: executing ${changeSetName}`);

  let status = "";
  const deadline = started + timeoutMinutes * 60_000;
  for (;;) {
    await Bun.sleep(POLL_MS);
    const s = describeStack(stack);
    if (s.StackStatus !== status) {
      status = s.StackStatus;
      console.log(`${new Date().toISOString()} ${stack}: ${status}`);
    }
    if (!status.endsWith("_IN_PROGRESS")) break;
    if (Date.now() > deadline) {
      throw new DeployFailure(`${stack} still ${status} after ${timeoutMinutes} minutes (the update goes on in AWS)`);
    }
  }
  if (status === "UPDATE_COMPLETE") {
    summary(`**${stack}**: UPDATE_COMPLETE.`);
    return;
  }

  const events = ((aws(["cloudformation", "describe-stack-events", "--stack-name", stack, "--max-items", "100"])[
    "StackEvents"
  ] as StackEvent[] | undefined) ?? [])
    .filter((e) => Date.parse(e.Timestamp) >= started - 60_000 && e.ResourceStatus.endsWith("_FAILED"))
    .reverse();
  for (const e of events) {
    console.log(`  ${e.LogicalResourceId} (${e.ResourceType}) ${e.ResourceStatus}: ${e.ResourceStatusReason ?? ""}`);
  }
  throw new DeployFailure(
    `${stack} ended ${status}${events[0] ? `; first failure: ${events[0].LogicalResourceId}: ${events[0].ResourceStatusReason ?? ""}` : ""}`,
  );
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`::error::${message}`);
  summary(`**Stack update failed**: ${message}`);
  process.exit(1);
});
