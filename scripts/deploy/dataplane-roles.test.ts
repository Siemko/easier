import { expect, test } from "bun:test";

/**
 * ControlPlaneRole names the CodeBuild projects it starts by ARN built from their names, not `!GetAtt`: a reference
 * makes every change to a project (its buildspec) show the role as modified, which CI refuses (IAM changes need an
 * admin deploy). So the names written in the role must stay the projects' own `Name`.
 */
const dataPlane = await Bun.file(new URL("../../infra/byoc/cloudformation/easier-dataplane.yaml", import.meta.url)).text();

/** A top-level resource's block (from its `  Name:` line to the next resource). */
function resource(name: string): string {
  const start = dataPlane.indexOf(`\n  ${name}:\n`);
  expect(start).toBeGreaterThan(-1);
  const next = dataPlane.slice(start + 1).search(/\n {2}[A-Za-z0-9]+:\n/);
  return dataPlane.slice(start + 1, next < 0 ? undefined : start + 1 + next + 1);
}

const projectName = (logicalId: string) => /\n {6}Name: !Sub "([^"]+)"/.exec(resource(logicalId))?.[1];

test("ControlPlaneRole starts exactly the builder projects, by their names, without depending on them", () => {
  const role = resource("ControlPlaneRole");
  expect(role).not.toMatch(/!GetAtt (AppBuilderProject|StaticBuilderProject)\b/);
  expect(role).not.toMatch(/!Ref (AppBuilderProject|StaticBuilderProject)\b/);
  const arns = [...role.matchAll(/arn:aws:codebuild:\$\{AWS::Region\}:\$\{AWS::AccountId\}:project\/([^"]+)"/g)].map((m) => m[1]);
  expect(arns).toEqual([projectName("AppBuilderProject"), projectName("StaticBuilderProject")]);
  expect(arns).toEqual(["easier-${EnvId}-builder", "easier-${EnvId}-static-builder"]);
});
