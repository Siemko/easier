import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import {
  AwsReconciler,
  AwsReconcilerStubLive,
  CONCURRENT_CHANGE,
  deployFunctionWith,
  readBuildOutputWith,
  sendConfiguration,
  type DeployLambdaImageInput,
  type LambdaApi,
} from "./index.ts";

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

function awsError(name: string): Error {
  return Object.assign(new Error(`${name} (simulated)`), { name });
}

/**
 * `$LATEST` with Lambda's revision semantics: every update starts InProgress with a new RevisionId, and completing it
 * (observed on the next GetFunction) assigns another one. `after` hooks run right after a command, e.g. to let a stale
 * worker write.
 */
class FakeLambda implements LambdaApi {
  revision = "r0";
  private revisions = 0;
  status: "Successful" | "InProgress" = "Successful";
  image = "repo:old";
  config: Record<string, unknown> = {};
  readonly versions: Array<{ readonly image: string; readonly env: unknown }> = [];
  readonly after: Record<string, () => void> = {};

  async send(command: { constructor: { name: string }; input: Record<string, any> }): Promise<any> {
    const name = command.constructor.name.replace(/Command$/, "");
    const result = this.handle(name, command.input);
    const hook = this.after[name];
    delete this.after[name];
    hook?.();
    return result;
  }

  /** A write that skips every precondition (a worker that lost its lease) and completes at once. */
  staleWrite(image: string): void {
    this.image = image;
    this.newRevision();
  }

  private handle(name: string, input: Record<string, any>): unknown {
    switch (name) {
      case "GetFunction": {
        if (input["Qualifier"]) return { Configuration: { State: "Active", LastUpdateStatus: "Successful" } };
        if (this.status === "InProgress") {
          this.status = "Successful";
          this.newRevision();
        }
        return {
          Configuration: { ...this.config, CodeSha256: sha(this.image), RevisionId: this.revision, State: "Active" },
          Code: { ImageUri: this.image },
        };
      }
      case "UpdateFunctionCode":
        this.precondition(input["RevisionId"]);
        this.image = input["ImageUri"];
        this.startUpdate();
        return { CodeSha256: sha(this.image), RevisionId: this.revision };
      case "UpdateFunctionConfiguration": {
        this.precondition(input["RevisionId"]);
        const { FunctionName: _, RevisionId: __, ...config } = input;
        this.config = config;
        this.startUpdate();
        return { RevisionId: this.revision };
      }
      case "PublishVersion":
        this.precondition(input["RevisionId"]);
        if (input["CodeSha256"] !== sha(this.image)) throw awsError("PreconditionFailedException");
        this.versions.push({ image: this.image, env: (this.config["Environment"] as any)?.Variables });
        return { FunctionArn: "arn:aws:lambda:eu-west-1:1:function:fn", Version: String(this.versions.length) };
      default:
        throw new Error(`unexpected ${name}`);
    }
  }

  private precondition(revisionId: string | undefined): void {
    if (this.status === "InProgress") throw awsError("ResourceConflictException");
    if (revisionId !== this.revision) throw awsError("PreconditionFailedException");
  }

  private startUpdate(): void {
    this.status = "InProgress";
    this.newRevision();
  }

  private newRevision(): void {
    this.revision = `r${++this.revisions}`;
  }
}

const sha = (image: string) => `sha-of-${image}`;

const rollout: DeployLambdaImageInput = {
  env: { accountId: "1", region: "eu-west-1", roleArn: "arn:aws:iam::1:role/x", externalId: "x" },
  functionName: "fn",
  roleArn: "arn:aws:iam::1:role/easier-test-app-abc",
  imageUri: "repo:new",
  memoryMb: 512,
  timeoutSeconds: 60,
  environment: { PORT: "8080" },
  logGroupName: "/easier/test/apps/app_1",
};

describe("deployFunctionWith (conditional writes)", () => {
  test("publishes exactly its own image and configuration", async () => {
    const lambda = new FakeLambda();
    expect(await deployFunctionWith(lambda, rollout)).toBe("arn:aws:lambda:eu-west-1:1:function:fn:1");
    expect(lambda.versions).toEqual([{ image: "repo:new", env: { PORT: "8080" } }]);
  });

  test("a stale write right before the publish makes it fail instead of publishing the wrong image", async () => {
    const lambda = new FakeLambda();
    // Lands after our configuration update completed and was verified, just before PublishVersion.
    const original = lambda.send.bind(lambda);
    lambda.send = async (command) => {
      if (command.constructor.name === "PublishVersionCommand") lambda.staleWrite("repo:stale");
      return original(command);
    };
    await expect(deployFunctionWith(lambda, rollout)).rejects.toThrow(CONCURRENT_CHANGE);
    expect(lambda.versions).toEqual([]);
  });

  test("a stale write between the update and the publish is detected before publishing", async () => {
    const lambda = new FakeLambda();
    lambda.after["UpdateFunctionConfiguration"] = () => {
      lambda.status = "Successful";
      lambda.staleWrite("repo:stale");
    };
    await expect(deployFunctionWith(lambda, rollout)).rejects.toThrow(CONCURRENT_CHANGE);
    expect(lambda.versions).toEqual([]);
  });

  test("updates are conditional on the revision this rollout observed", async () => {
    const lambda = new FakeLambda();
    const original = lambda.send.bind(lambda);
    lambda.send = async (command) => {
      if (command.constructor.name === "UpdateFunctionCodeCommand") lambda.staleWrite("repo:stale");
      return original(command);
    };
    await expect(deployFunctionWith(lambda, rollout)).rejects.toThrow(CONCURRENT_CHANGE);
    expect(lambda.image).toBe("repo:stale");
    expect(lambda.versions).toEqual([]);
  });
});

describe("readBuildOutputWith (a static build's output archive)", () => {
  const input = { bucketName: "b", key: "_staging/static-builds/app/abc/output.zip", maxBytes: 10 };
  const body = (...chunks: number[]) => (async function* () { for (const n of chunks) yield new Uint8Array(n).fill(7); })();
  const s3 = (respond: () => unknown) => ({ send: async () => respond() }) as never;

  test("an object that isn't there is null, other errors pass through", async () => {
    expect(await readBuildOutputWith(s3(() => { throw awsError("NoSuchKey"); }), input)).toBeNull();
    await expect(readBuildOutputWith(s3(() => { throw awsError("AccessDenied"); }), input)).rejects.toThrow("AccessDenied");
  });

  test("its bytes are returned whole when within the limit", async () => {
    const out = await readBuildOutputWith(s3(() => ({ ContentLength: 10, Body: body(4, 6) })), input);
    expect(out).toEqual(new Uint8Array(10).fill(7));
  });

  test("a declared size over the limit is refused without reading the body", async () => {
    let read = false;
    const lazy = { [Symbol.asyncIterator]: () => { read = true; return body(1)[Symbol.asyncIterator](); } };
    await expect(readBuildOutputWith(s3(() => ({ ContentLength: 11, Body: lazy })), input)).rejects.toThrow("BuildOutputTooLarge");
    expect(read).toBe(false);
  });

  test("a stream longer than it declared is cut off at the limit", async () => {
    await expect(readBuildOutputWith(s3(() => ({ ContentLength: 3, Body: body(4, 4, 4) })), input)).rejects.toThrow("BuildOutputTooLarge");
    await expect(readBuildOutputWith(s3(() => ({ Body: body(11) })), input)).rejects.toThrow("BuildOutputTooLarge");
  });
});
