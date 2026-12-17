import { describe, expect, test } from "bun:test";
import { ApiError, toApiError } from "../api.ts";
import { explainDeployError, explainLinkError } from "./deploy-errors.ts";

/** The Control Plane's error body for a code, as `apiFetch` turns it into an ApiError. */
const apiError = (status: number, body: Record<string, unknown>): ApiError => toApiError(status, body);

describe("deploy errors in plain words", () => {
  test("a taken name points at the name field", () => {
    const p = explainDeployError(apiError(403, { error: "app_slug_taken_or_forbidden" }));
    expect(p).toMatchObject({ title: "That name is taken", field: "name" });
    expect(p.fix).toContain("Pick another name");
  });

  test("a name a deleted preview still holds says so, and points at the name field", () => {
    const p = explainDeployError(
      apiError(409, { error: "name_held_by_deleted_app", message: "The name pr-5-site belongs to a deleted pull request preview." }),
    );
    expect(p).toMatchObject({ title: "That name belongs to a deleted preview", field: "name" });
    expect(p.fix).toContain("pr-5-site");
  });

  test("a name an app under review still holds says so, and points at the name field", () => {
    const p = explainDeployError(
      apiError(409, { error: "name_held_for_review", message: "The name site belongs to an app you deleted that Easier is still reviewing." }),
    );
    expect(p).toMatchObject({ title: "That name belongs to an app under review", field: "name" });
    expect(p.fix).toContain("still reviewing");
  });

  test("apps that need a runtime this environment doesn't offer share one plain explanation, keeping the server's words", () => {
    for (const error of [
      "dynamic_runtime_unavailable",
      "persistent_storage_unavailable",
      "websocket_runtime_unavailable",
      "container_runtime_unavailable",
    ]) {
      const message = `The server's reason for ${error}.`;
      expect(explainDeployError(apiError(422, { error, message }))).toEqual({ title: "This kind of app can't run here yet", fix: message });
      expect(explainDeployError(apiError(422, { error })).fix).toContain("Deploy a website");
    }
  });

  test("a secret names the file and line, and says where secrets go instead", () => {
    const p = explainDeployError(
      apiError(422, {
        error: "secret_leak_detected",
        message: "Hardcoded secret detected by Varlock scan. Move secrets to environment variables instead.",
        findings: [{ file: "server.ts", pattern: "aws", line: 12 }, { file: "config.js", line: 3 }],
      }),
    );
    expect(p.title).toBe("Your files contain a password or API key");
    expect(p.fix).toContain("Config & secrets");
    expect(p.details).toEqual(["server.ts, line 12", "config.js, line 3"]);
  });

  test("a plan limit keeps the server's explanation (which limit, and how to raise it)", () => {
    const message = "You have 10 of 10 active apps on the Free plan. Delete an app you no longer need first.";
    const p = explainDeployError(apiError(402, { error: "quota_exceeded", message, limit: "active_apps" }));
    expect(p).toEqual({ title: "You've reached a limit of your plan", fix: message });
    // Billing on, on Free: the refusal offers the upgrade (the plan card in Settings).
    const free = explainDeployError(apiError(402, { error: "quota_exceeded", message, upgrade_plan: "pro" }));
    expect(free.upgrade).toEqual({ label: "Upgrade to Pro", href: "/settings#plan" });
  });

  test("upload problems say what to change", () => {
    const tooLarge = apiError(413, { error: "payload_too_large", message: "Request body exceeds the 10 MB limit" });
    expect(explainDeployError(tooLarge, "files").fix).toContain("drop the .zip");
    // A .zip that was too large: making a .zip isn't the fix.
    expect(explainDeployError(tooLarge, "zip").fix).toContain("Make the .zip smaller");
    expect(explainDeployError(tooLarge, "zip").fix).not.toContain("drop the .zip");
    expect(explainDeployError(apiError(400, { error: "empty_zip" })).title).toBe("That .zip is empty");
    expect(explainDeployError(apiError(400, { error: "no_deployable_files_in_zip" })).fix).toContain("index.html");
    const zip = explainDeployError(apiError(400, { error: "invalid_zip_archive", message: "Zip entry escapes the archive" }));
    expect(zip.details).toEqual(["Zip entry escapes the archive"]);
    expect(explainDeployError(apiError(400, { error: "files map required" })).field).toBe("files");
  });

  test("build and manifest failures show the server's specifics", () => {
    const build = explainDeployError(apiError(422, { error: "build_failed", message: "bun install failed:\nerror: left-pad not found" }));
    expect(build.title).toBe("Your app didn't build");
    expect(build.details?.[0]).toContain("left-pad");
    expect(explainDeployError(apiError(422, { error: "invalid_manifest", message: "easier.toml is not valid TOML: x" })).details).toEqual([
      "easier.toml is not valid TOML: x",
    ]);
    // A field's problems, one line each, without the summary and the agent-facing pointer around them.
    expect(
      explainDeployError(
        apiError(422, {
          error: "invalid_manifest",
          message: "easier.toml has a problem:\n- crons[0].path is missing …\nThe easier.toml reference: …",
          problems: ["crons[0].path is missing …"],
        }),
      ).details,
    ).toEqual(["crons[0].path is missing …"]);
    // Past eight, the rest are counted rather than dropped.
    const many = Array.from({ length: 10 }, (_, i) => `crons[${i}].path is missing …`);
    const details = explainDeployError(apiError(422, { error: "invalid_manifest", message: "…", problems: many })).details;
    expect(details).toHaveLength(8);
    expect(details?.at(-1)).toBe("…and 3 more");
  });

  test("GitHub problems point at the repository field", () => {
    expect(explainDeployError(apiError(400, { error: "git_clone_failed", message: "not found" })).field).toBe("repo");
    expect(explainDeployError(apiError(400, { error: "invalid_github_url", message: "Provide a valid URL" })).field).toBe("repo");
  });

  test("unknown codes fall back to the server's words; bare codes and outages never reach people", () => {
    expect(explainDeployError(apiError(409, { error: "something_new", message: "Something new happened." })).fix).toBe("Something new happened.");
    // A bare code isn't a sentence: a generic next step instead.
    expect(explainDeployError(apiError(400, { error: "weird_code" })).fix).toBe("Try again in a moment.");
    const outage = explainDeployError(apiError(500, { error: "internal_error" }));
    expect(outage.title).toBe("Something went wrong on our side");
    expect(explainDeployError(apiError(429, {})).title).toBe("Too many deploys in a row");
    expect(explainDeployError(new TypeError("Failed to fetch")).title).toBe("Can't reach Easier");
  });

  test("when the answer is lost, the outcome is unknown: check the releases, don't claim nothing was published", () => {
    for (const p of [explainDeployError(new TypeError("Failed to fetch")), explainDeployError(apiError(502, { error: "bad_gateway" }))]) {
      expect(p.fix).not.toMatch(/nothing was published/i);
      expect(p.fix).toContain("can't tell whether the deploy went through");
      expect(p.fix).toContain("releases");
    }
  });
});

describe("linking an app to a connected repository", () => {
  test("no write access on GitHub says what permission is needed, with the server's reason", () => {
    const p = explainLinkError(apiError(403, { error: "github_access_lost", message: "Can't link: you only have read access to acme/site." }));
    expect(p).toMatchObject({ title: "You need write access to that repository", field: "repo" });
    expect(p.fix).toContain("write or admin");
    expect(p.details).toEqual(["Can't link: you only have read access to acme/site."]);
  });

  test("a repository Easier can't reach points at Settings → GitHub", () => {
    const p = explainLinkError(apiError(404, { error: "github_repository_not_connected", message: "Connect GitHub …" }));
    expect(p.title).toBe("Easier can't reach that repository");
    expect(p.fix).toContain("Settings");
  });

  test("GitHub being down, a bad branch and a person-only action are told apart", () => {
    expect(explainLinkError(apiError(503, { error: "github_unavailable" })).title).toBe("GitHub didn't answer");
    expect(explainLinkError(apiError(400, { error: "invalid_branch" })).field).toBe("branch");
    expect(explainLinkError(apiError(403, { error: "human_required", message: "Only a person can…" })).title).toBe(
      "Only a person can link a repository",
    );
    expect(explainLinkError(apiError(404, { error: "github_app_not_configured" })).title).toBe("GitHub deploys aren't enabled here");
  });

  test("anything else is generic, and a lost connection says so", () => {
    expect(explainLinkError(apiError(500, { error: "internal_error" })).title).toBe("Something went wrong on our side");
    expect(explainLinkError(apiError(418, { error: "teapot", message: "I am a teapot" })).fix).toBe("I am a teapot");
    expect(explainLinkError(new TypeError("Failed to fetch")).title).toBe("Can't reach Easier");
  });
});
