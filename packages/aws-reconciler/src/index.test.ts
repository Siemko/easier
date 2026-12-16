import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { Effect } from "effect";
import {
  AwsReconciler,
  AwsReconcilerStubLive,
  buildEnvironmentOverrides,
  CONCURRENT_CHANGE,
  deployFunctionWith,
  PRESIGN_SESSION_MARGIN_SECONDS,
  presignSessionName,
  presignStaticBuildWith,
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


describe("presignStaticBuildWith (a static build's source URL and output upload)", () => {
  const NOW = Date.parse("2026-12-15T12:00:00Z");
  const EXPIRES = 30 * 60;
  const MAX = 50 * 1024 * 1024;
  const input = {
    bucketName: "test-bucket",
    sourceS3Key: "_staging/static-builds/app_1/abc/source.zip",
    outputS3Key: "_staging/static-builds/app_1/abc/output.zip",
    expiresInSeconds: EXPIRES,
    maxOutputBytes: MAX,
  };
  // A session token as long as a real one (a chained role session's is around a kilobyte).
  const TOKEN = "FwoGZXIvYXdz".repeat(100);
  const session = (expiresInSeconds: number) => ({
    accessKeyId: "ASIAEXAMPLEEXAMPLE12",
    secretAccessKey: "secret-key-for-tests",
    sessionToken: TOKEN,
    expiration: new Date(NOW + expiresInSeconds * 1000),
  });
  const deps = (grant: (asked: number) => number, asked: number[] = []) => ({
    region: "eu-west-1",
    now: () => NOW,
    session: async (durationSeconds: number) => {
      asked.push(durationSeconds);
      return session(grant(durationSeconds));
    },
  });
  // The SDK signs with the real clock, which is also what its policy's `expiration` is computed from: freeze it at the
  // same instant the credentials are validated against, so both generated expirations can be compared to theirs.
  beforeEach(() => setSystemTime(new Date(NOW)));
  afterEach(() => setSystemTime());
  const policyOf = (fields: Readonly<Record<string, string>>) =>
    JSON.parse(Buffer.from(fields["Policy"]!, "base64").toString("utf8")) as {
      expiration: string;
      conditions: Array<unknown>;
    };

  test("the source URL reads exactly source.zip, for the whole expiry", async () => {
    const out = await presignStaticBuildWith(deps((d) => d), input);
    const url = new URL(out.sourceUrl);
    expect(url.protocol).toBe("https:");
    expect(url.hostname).toBe("test-bucket.s3.eu-west-1.amazonaws.com");
    expect(url.pathname).toBe("/_staging/static-builds/app_1/abc/source.zip");
    expect(url.searchParams.get("X-Amz-Expires")).toBe(String(EXPIRES));
    expect(url.searchParams.get("X-Amz-Security-Token")).toBe(TOKEN);
    expect(url.searchParams.get("X-Amz-Date")).toMatch(/^\d{8}T\d{6}Z$/);
    // A GET: nothing in the URL names another method, key or bucket.
    expect(url.searchParams.get("x-id")).toBe("GetObject");
  });

  test("both URLs expire no later than the credentials that signed them", async () => {
    // The session lasts the expiry plus the margin (what the control plane asks STS for).
    const credentialExpiry = NOW + (EXPIRES + PRESIGN_SESSION_MARGIN_SECONDS) * 1000;
    const out = await presignStaticBuildWith(deps((d) => d), input);
    const url = new URL(out.sourceUrl);
    const signed = url.searchParams.get("X-Amz-Date")!; // 20261215T120000Z
    const signedAt = Date.parse(signed.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
    const getExpiry = signedAt + Number(url.searchParams.get("X-Amz-Expires")) * 1000;
    expect(signedAt).toBe(NOW);
    expect(getExpiry).toBe(NOW + EXPIRES * 1000);
    expect(getExpiry).toBeLessThanOrEqual(credentialExpiry);
    const postExpiry = Date.parse(policyOf(out.outputUpload.fields).expiration);
    expect(postExpiry).toBe(NOW + EXPIRES * 1000);
    expect(postExpiry).toBeLessThanOrEqual(credentialExpiry);
    // Even a session that lasts exactly as long as the URLs (the least the guard accepts) is enough.
    const exact = await presignStaticBuildWith(deps(() => EXPIRES), input);
    expect(Date.parse(policyOf(exact.outputUpload.fields).expiration)).toBeLessThanOrEqual(NOW + EXPIRES * 1000);
  });

  test("the output upload is a POST policy for exactly output.zip, 1 byte to the cap, expiring with the URLs", async () => {
    const { outputUpload } = await presignStaticBuildWith(deps((d) => d), input);
    expect(outputUpload.url).toBe("https://test-bucket.s3.eu-west-1.amazonaws.com/");
    expect(outputUpload.fields["key"]).toBe(input.outputS3Key);
    expect(outputUpload.fields["X-Amz-Security-Token"]).toBe(TOKEN);
    const policy = policyOf(outputUpload.fields);
    expect(policy.conditions).toContainEqual(["content-length-range", 1, MAX]);
    expect(policy.conditions).toContainEqual({ bucket: "test-bucket" });
    // The key is pinned exactly (never a starts-with prefix).
    expect(policy.conditions).toContainEqual({ key: input.outputS3Key });
    expect(JSON.stringify(policy.conditions)).not.toContain("starts-with");
    // Expires `expiresInSeconds` from now (the clock is frozen).
    expect(Date.parse(policy.expiration)).toBe(NOW + EXPIRES * 1000);
  });

  test("signs with a session asked to outlive the URLs by the margin", async () => {
    const asked: number[] = [];
    await presignStaticBuildWith(deps((d) => d, asked), input);
    expect(asked).toEqual([EXPIRES + PRESIGN_SESSION_MARGIN_SECONDS]);
    expect(asked[0]!).toBeGreaterThan(EXPIRES);
    // STS's floor is 900 s: a short expiry never asks for less.
    const short: number[] = [];
    await presignStaticBuildWith(deps((d) => d, short), { ...input, expiresInSeconds: 60 });
    expect(short).toEqual([900]);
    // A chained session lasts an hour at most: never ask for more.
    const long: number[] = [];
    await presignStaticBuildWith(deps((d) => d, long), { ...input, expiresInSeconds: 3000 });
    expect(long).toEqual([3600]);
  });

  test("refuses to hand out URLs when the session it got would expire before them", async () => {
    // The role's maximum session duration (or the 15-minute default session) cut the session short.
    await expect(presignStaticBuildWith(deps(() => 900), input)).rejects.toThrow("would expire before");
    await expect(presignStaticBuildWith(deps(() => EXPIRES - 1), input)).rejects.toThrow("would expire before");
    await presignStaticBuildWith(deps(() => EXPIRES), input);
    // No expiry reported: can't be vouched for.
    await expect(
      presignStaticBuildWith({ region: "eu-west-1", session: async () => ({ ...session(3600), expiration: undefined }) }, input),
    ).rejects.toThrow("would expire before");
  });

});

describe("presignSessionName (CloudTrail's trace of whose URLs a signer made)", () => {
  const valid = /^[\w+=,.@-]{2,64}$/;

  test("carries the release id, within STS's rules for a session name", () => {
    expect(presignSessionName("rel_0123456789abcdef")).toBe("easier-presign-rel_0123456789abcdef");
    expect(presignSessionName()).toMatch(valid);
    for (const label of ["rel_" + "a".repeat(100), "weird id/with spaces & symbols!", "", "-", "é".repeat(80)]) {
      const name = presignSessionName(label);
      expect(name).toMatch(valid);
      expect(name.startsWith("easier-presign")).toBe(true);
    }
    expect(presignSessionName("rel_" + "a".repeat(100)).length).toBe(64);
  });
});

describe("buildEnvironmentOverrides", () => {
  const base = {
    env: { accountId: "1", region: "eu-west-1", roleArn: "arn:aws:iam::1:role/r", externalId: "e" },
    projectName: "p",
    appId: "app_1",
    releaseId: "rel_1",
    sourceS3Key: "k/source.zip",
  };
  const asMap = (input: Parameters<typeof buildEnvironmentOverrides>[0]) =>
    Object.fromEntries(buildEnvironmentOverrides(input).map((v) => [v.name, v.value]));

  test("a server build gets exactly what it always did", () => {
    expect(asMap({ ...base, shimImage: "shim:1" })).toEqual({
      APP_ID: "app_1",
      RELEASE_ID: "rel_1",
      SOURCE_S3_KEY: "k/source.zip",
      SHIM_IMAGE: "shim:1",
    });
  });

  test("the control plane's language decision rides along as EASIER_APP_LANG, and is absent when there is none", () => {
    expect(asMap({ ...base, appLang: "python" })["EASIER_APP_LANG"]).toBe("python");
    expect(asMap({ ...base, appLang: "next" })["EASIER_APP_LANG"]).toBe("next");
    expect("EASIER_APP_LANG" in asMap(base)).toBe(false);
  });

  test("the frameworks the Python files import ride along as EASIER_PY_FRAMEWORKS, space-separated, and are absent when empty", () => {
    expect(asMap({ ...base, appLang: "python", appFrameworks: ["streamlit", "fastapi"] })["EASIER_PY_FRAMEWORKS"]).toBe("streamlit fastapi");
    expect("EASIER_PY_FRAMEWORKS" in asMap({ ...base, appFrameworks: [] })).toBe(false);
    expect("EASIER_PY_FRAMEWORKS" in asMap(base)).toBe(false);
  });

  test("a static build gets its presigned URLs next to the keys (still set for the buildspec's fallback)", () => {
    const vars = asMap({
      ...base,
      outputS3Key: "k/output.zip",
      sourceUrl: "https://b.s3.eu-west-1.amazonaws.com/k/source.zip?X-Amz-Signature=s",
      outputUpload: { url: "https://b.s3.eu-west-1.amazonaws.com/", fields: { key: "k/output.zip", Policy: "p" } },
    });
    expect(vars["SOURCE_URL"]).toContain("X-Amz-Signature=s");
    expect(vars["OUTPUT_UPLOAD_URL"]).toBe("https://b.s3.eu-west-1.amazonaws.com/");
    expect(JSON.parse(vars["OUTPUT_UPLOAD_FIELDS"]!)).toEqual({ key: "k/output.zip", Policy: "p" });
    expect(vars["OUTPUT_S3_KEY"]).toBe("k/output.zip");
    expect(buildEnvironmentOverrides({ ...base, sourceUrl: "https://x" }).every((v) => v.type === "PLAINTEXT")).toBe(true);
  });
});
