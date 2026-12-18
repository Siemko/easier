import { describe, expect, test } from "bun:test";
import { DomainError } from "./errors.ts";
import { parseManifest } from "./deploy.ts";
import { unknownManifestKeys } from "./manifest-problems.ts";

const manifest = (toml: string) => ({ "easier.toml": new TextEncoder().encode(toml) });

/** The `problems` an invalid easier.toml is refused with. */
function problemsOf(toml: string): string[] {
  try {
    parseManifest(manifest(toml));
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    const e = err as DomainError;
    expect(e.code).toBe("invalid_manifest");
    expect(e.status).toBe(422);
    return e.details?.["problems"] as string[];
  }
  throw new Error("expected easier.toml to be refused");
}

describe("invalid easier.toml: one plain line per field (#75)", () => {
  test("a cron without its path says what path is, with an example", () => {
    const problems = problemsOf('[[crons]]\nname = "digest"\nschedule = "0 7 * * *"\n');
    expect(problems).toEqual([
      'crons[0].path is missing; it takes the path on the app Easier POSTs to when the job runs (e.g. path = "/cron/digest").',
    ]);
  });

  test("a value of the wrong kind names what it was and what the field takes, once", () => {
    expect(problemsOf('[resources]\nmemory = "4gb"\n')).toEqual([
      'resources.memory is "4gb"; it takes "512mb" (the default), "1gb" or "2gb" (a serverless app also takes "128mb" or "256mb").',
    ]);
    const schedule = problemsOf('[[crons]]\nname = "d"\nschedule = 7\npath = "/x"\n');
    expect(schedule).toHaveLength(1);
    expect(schedule[0]).toStartWith("crons[0].schedule is 7; it takes when it runs: a 5-field cron");
    expect(problemsOf('[[webhooks]]\npath = "/h"\nmethods = ["POST", "HEAD"]\n')).toEqual([
      'webhooks[0].methods[1] is "HEAD"; it takes one of "GET", "POST", "PUT", "PATCH" or "DELETE".',
    ]);
  });

  test("a webhook or cron path the proxy could never match says why and what a path looks like", () => {
    const hook = problemsOf('[[webhooks]]\npath = "/hooks/café"\nmethods = ["POST"]\n');
    expect(hook).toHaveLength(1);
    expect(hook[0]).toStartWith('webhooks[0].path is "/hooks/café"; it may only contain ASCII letters, digits and - . _ ~ /');
    expect(hook[0]).toContain('(e.g. "/hooks/github")');
    expect(problemsOf('[[crons]]\nname = "d"\nschedule = "@daily"\npath = "cron/d"\n')[0]).toStartWith(
      'crons[0].path is "cron/d"; it must start with /.',
    );
    expect(problemsOf('[[webhooks]]\npath = "/hooks//x"\nmethods = ["POST"]\n')[0]).toContain("must not contain //");
    expect(() => parseManifest(manifest('[[webhooks]]\npath = "/hooks/x"\nmethods = ["POST"]\n'))).not.toThrow();
    // A trailing slash is allowed (Django's path('webhooks/stripe/')): the proxy then wants exactly that form.
    expect(() => parseManifest(manifest('[[webhooks]]\npath = "/webhooks/stripe/"\nmethods = ["POST"]\n'))).not.toThrow();
  });

  test("two webhook or cron paths that differ only in case or a trailing / are refused, saying what to do", () => {
    const hooks = problemsOf(
      '[[webhooks]]\npath = "/Hooks/Events"\nmethods = ["GET"]\n[[webhooks]]\npath = "/hooks/events"\nmethods = ["POST"]\n',
    );
    expect(hooks).toEqual([
      'webhooks[1].path is "/hooks/events"; it differs only in letter case or a trailing / from webhooks[0].path "/Hooks/Events": use one spelling of it in both (requests must use it exactly as written).',
    ]);
    const crons = problemsOf(
      '[[crons]]\nname = "a"\nschedule = "@daily"\npath = "/cron/d"\n[[crons]]\nname = "b"\nschedule = "@hourly"\npath = "/cron/d/"\n',
    );
    expect(crons).toHaveLength(1);
    expect(crons[0]).toStartWith('crons[1].path is "/cron/d/"; it differs only in letter case or a trailing / from crons[0].path "/cron/d"');
    expect(crons[0]).not.toMatch(/method|signature/);
  });

  test("a webhook and a cron can't share a path, however spelled", () => {
    const mixed = problemsOf(
      '[[webhooks]]\npath = "/jobs/run"\nmethods = ["POST"]\n[[crons]]\nname = "j"\nschedule = "@daily"\npath = "/jobs/run/"\n',
    );
    expect(mixed).toHaveLength(1);
    expect(mixed[0]).toStartWith('crons[0].path is "/jobs/run/"; it is also the path of webhooks[0].path "/jobs/run"');
    expect(mixed[0]).toContain("give one of them another path");
    expect(mixed[0]).not.toContain("starts with /");
    expect(problemsOf('[[webhooks]]\npath = "/jobs/run"\nmethods = ["POST"]\n[[crons]]\nname = "j"\nschedule = "@daily"\npath = "/jobs/run"\n')).toHaveLength(1);
  });

  test("the identical path in several rules of one kind deploys", () => {
    const deploys = (toml: string) => expect(() => parseManifest(manifest(toml))).not.toThrow();
    deploys('[[webhooks]]\npath = "/hooks/a"\nmethods = ["POST"]\n[[webhooks]]\npath = "/hooks/b"\nmethods = ["POST"]\n');
    deploys('[[webhooks]]\npath = "/hooks/a"\nmethods = ["GET"]\n[[webhooks]]\npath = "/hooks/a"\nmethods = ["POST"]\n');
    deploys(
      '[[crons]]\nname = "a"\nschedule = "@daily"\npath = "/__cron/x"\n[[crons]]\nname = "b"\nschedule = "@hourly"\npath = "/__cron/x"\n',
    );
  });

  test("[crons] as one table instead of a list of [[crons]] says to use double brackets", () => {
    const problems = problemsOf('[crons]\nname = "x"\nschedule = "@daily"\npath = "/x"\n');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("crons is ");
    expect(problems[0]).toContain("[[crons]] (double brackets)");
  });

  test("the message lists every problem and where the format is documented", () => {
    try {
      parseManifest(manifest('build = "yes"\n[[crons]]\nname = "d"\nschedule = "@daily"\n'));
      throw new Error("expected a refusal");
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toStartWith("easier.toml has 2 problems:\n- ");
      expect(message).toContain("- build is \"yes\"; it takes true or false");
      expect(message).toContain("- crons[0].path is missing");
      expect(message).toContain("get_manifest_reference");
      expect(message).not.toContain("Expected undefined");
    }
  });

  test("a valid file still parses", () => {
    expect(parseManifest(manifest('[[crons]]\nname = "d"\nschedule = "0 7 * * *"\ntimezone = "Europe/Warsaw"\npath = "/cron/d"\n'))?.crons).toEqual([
      { name: "d", schedule: "0 7 * * *", timezone: "Europe/Warsaw", path: "/cron/d" },
    ]);
  });
});

describe("unknownManifestKeys", () => {
  test("names keys Easier ignores, with the one most likely meant", () => {
    expect(
      unknownManifestKeys({
        cron: [{ name: "d" }],
        jobs: [],
        builds: true,
        crons: [{ name: "d", schedule: "@daily", url: "/x", tz: "UTC" }],
        webhooks: [{ path: "/h", method: ["POST"] }],
        resources: { memroy: "1gb" },
        colour: "red",
      }),
    ).toEqual([
      "`cron` isn't an easier.toml key, so it was ignored; did you mean [[crons]]?",
      "`jobs` isn't an easier.toml key, so it was ignored; did you mean [[crons]]?",
      "`builds` isn't an easier.toml key, so it was ignored; did you mean `build`?",
      "`colour` isn't an easier.toml key, so it was ignored.",
      "`resources.memroy` isn't an easier.toml key, so it was ignored; did you mean `memory`?",
      "`crons[0].url` isn't an easier.toml key, so it was ignored; did you mean `path`?",
      "`crons[0].tz` isn't an easier.toml key, so it was ignored; did you mean `timezone`?",
      "`webhooks[0].method` isn't an easier.toml key, so it was ignored; did you mean `methods`?",
    ]);
  });

  test("a short key gets a guess only when one letter off", () => {
    expect(unknownManifestKeys({ ram: "1gb", nme: "x" })).toEqual([
      "`ram` isn't an easier.toml key, so it was ignored.",
      "`nme` isn't an easier.toml key, so it was ignored; did you mean `name`?",
    ]);
  });

  test("knows the [security] table and names a misspelt key in it", () => {
    expect(unknownManifestKeys({ security: { allow_cross_site_requests: true } })).toEqual([]);
    expect(unknownManifestKeys({ security: { allow_cross_site_request: true } })).toEqual([
      "`security.allow_cross_site_request` isn't an easier.toml key, so it was ignored; did you mean `allow_cross_site_requests`?",
    ]);
  });

  test("reads [security] allow_cross_site_requests from the manifest", () => {
    expect(parseManifest(manifest("[security]\nallow_cross_site_requests = true\n"))?.security).toEqual({
      allow_cross_site_requests: true,
    });
    expect(problemsOf('[security]\nallow_cross_site_requests = "yes"\n')[0]).toContain("allow_cross_site_requests");
  });

  test("looks inside a webhook's verify table and each connector", () => {
    expect(
      unknownManifestKeys({
        webhooks: [{ path: "/h", methods: ["POST"], verify: { type: "hmac-sha256", header: "X", secret_env: "S", prefx: "sha256=" } }],
        connectors: { chat: { use: "slack", reson: "post digests" } },
      }),
    ).toEqual([
      "`webhooks[0].verify.prefx` isn't an easier.toml key, so it was ignored; did you mean `prefix`?",
      "`connectors.chat.reson` isn't an easier.toml key, so it was ignored; did you mean `reason`?",
    ]);
  });

  test("a manifest of known keys has none", () => {
    expect(
      unknownManifestKeys({
        name: "x",
        build: true,
        static: { output: "dist", spa_fallback: true },
        resources: { memory: "1gb" },
        crons: [{ name: "d", schedule: "@daily", timezone: "UTC", path: "/d" }],
        webhooks: [{ path: "/h", methods: ["POST"], verify: { type: "slack-signing", secret_env: "S" } }],
        connectors: { chat: { use: "slack", reason: "post digests" } },
      }),
    ).toEqual([]);
    expect(unknownManifestKeys(null)).toEqual([]);
  });
});
