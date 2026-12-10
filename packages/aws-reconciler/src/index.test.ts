import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { AwsReconciler, AwsReconcilerStubLive, sendConfiguration } from "./index.ts";

describe("@easier/aws-reconciler", () => {
  test("verifies valid cross-account IAM role ARNs", async () => {
    const program = Effect.gen(function* () {
      const reconciler = yield* AwsReconciler;
      return yield* reconciler.verifyEnvironmentRole({
        accountId: "123456789012",
        region: "us-east-1",
        roleArn: "arn:aws:iam::123456789012:role/EasierControlPlaneRole-env_01",
        externalId: "ext_test",
      });
    }).pipe(Effect.provide(AwsReconcilerStubLive));

    const result = await Effect.runPromise(program);
    expect(result.verified).toBe(true);
  });

  test("errors from calls carrying the function configuration never echo AWS text", async () => {
    const awsError = Object.assign(new Error("Value 'hunter2-secret' at 'environment.variables' failed"), {
      name: "InvalidParameterValueException",
    });
    const call = sendConfiguration(() => Promise.reject(awsError));
    await expect(call).rejects.toThrow(
      "AWS Lambda rejected the function configuration (InvalidParameterValueException)",
    );
    await call.catch((err: Error) => expect(err.message).not.toContain("hunter2"));
  });
});
