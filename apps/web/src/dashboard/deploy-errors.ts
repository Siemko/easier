/**
 * Deploy failures in plain words: what went wrong and what to do about it, from the Control Plane's error codes
 * (`{ error, message, ...details }`). No DOM; unit-tested in deploy-errors.test.ts.
 */
import { ApiError } from "../api.ts";
import { UPLOAD_LIMITS } from "../files.ts";

export interface DeployProblem {
  /** What went wrong, in a few words ("That name is taken"). */
  readonly title: string;
  /** What to do about it, as a sentence or two. */
  readonly fix: string;
  /** Specifics worth showing as is: the files with a secret, a build's last lines, the server's own words. */
  readonly details?: readonly string[];
  /** The form field to fix, when the problem is one field's. */
  readonly field?: "name" | "repo" | "branch" | "files";
  /** A plan limit the account can lift by upgrading (billing on, on Free: `upgrade_plan` "pro"): link to the plan card. */
  readonly upgrade?: { readonly label: string; readonly href: string };
  /** A page to go and look at (an app's Settings tab) when the dialog can't settle what happened itself. */
  readonly action?: { readonly label: string; readonly href: string };
}

const MB = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;
const CLI = "deploy it from your computer with the Easier CLI (`easier deploy`)";

/** A message the server wrote for people, or nothing when it only repeated its code. */
function serverWords(err: ApiError): string | undefined {
  const m = err.message.trim();
  return m && m !== err.code && !/^Request failed \(\d+\)$/.test(m) ? m : undefined;
}

/** A problem the dashboard found itself (before anything was sent): its message already says what to do. */
export function localProblem(title: string, fix: string): DeployProblem {
  return { title, fix, field: "files" };
}

/**
 * After a dropped connection or a server error, the release may have gone out anyway (the answer is what got lost):
 * say so, rather than "nothing was published", so nobody deploys twice blind.
 */
const OUTCOME_UNKNOWN = "We can't tell whether the deploy went through. Check the app's releases on its page before deploying again.";

/**
 * Explains why linking an app to a connected GitHub repository (`PUT /v1/apps/:id/github`) failed. The app itself
 * exists by then; the dialog says so next to this.
 */
export function explainLinkError(err: unknown): DeployProblem {
  if (!(err instanceof ApiError)) {
    if (err instanceof TypeError || !(err instanceof Error)) {
      return { title: "Can't reach Easier", fix: "Check your internet connection, then try again." };
    }
    return { title: "We couldn't link that repository", fix: err.message || "Try again in a moment." };
  }
  const said = serverWords(err);
  switch (err.code) {
    case "github_app_not_configured":
      return { title: "GitHub deploys aren't enabled here", fix: "Deploy a public repository by its address instead, or use the CLI." };
    case "human_required":
      return { title: "Only a person can link a repository", fix: "Sign in to the dashboard yourself to do this." };
    case "github_repository_not_connected":
      return {
        title: "Easier can't reach that repository",
        fix: "Open Settings → GitHub and choose Refresh. If it is still missing, install the Easier app on it with “Install or choose repositories”.",
        field: "repo",
      };
    case "github_access_lost":
      return {
        title: "You need write access to that repository",
        fix: "Linking needs write or admin permission on GitHub. Ask an owner of the repository for it, or pick another repository.",
        details: said ? [said] : undefined,
        field: "repo",
      };
    case "invalid_branch":
      return { title: "That isn't a valid branch name", fix: "Check the branch name, or leave it as the default branch.", field: "branch" };
    case "github_unavailable":
      return { title: "GitHub didn't answer", fix: "Try again in a minute." };
    case "github_request_failed":
      return { title: "GitHub refused the request", fix: "Refresh your GitHub connection in Settings, then try again.", details: said ? [said] : undefined };
    case "preview_follows_parent":
      return { title: "That app is a preview", fix: "Link the app it previews instead." };
    case "forbidden":
    case "app_slug_taken_or_forbidden":
      return { title: "You can't link that app", fix: "Only an owner or editor of the app can link it to a repository." };
  }
  if (err.status === 429) return { title: "Too many requests in a row", fix: said ?? "Wait a minute, then try again." };
  if (err.status >= 500) return { title: "Something went wrong on our side", fix: "Try again in a minute. If it keeps happening, tell the Easier team." };
  return { title: "We couldn't link that repository", fix: said ?? "Try again in a moment." };
}

/**
 * Explains why a deploy (creating the app, or sending its release) failed. `sent` is what was being deployed (a .zip,
 * files, a GitHub repository), for advice that depends on it.
 */
export function explainDeployError(err: unknown, sent?: "zip" | "files" | "github"): DeployProblem {
  if (!(err instanceof ApiError)) {
    if (err instanceof TypeError || !(err instanceof Error)) {
      return { title: "Can't reach Easier", fix: `Check your internet connection. ${OUTCOME_UNKNOWN}` };
    }
    return { title: "The deploy didn't go through", fix: err.message || "Try again in a moment." };
  }
  const said = serverWords(err);
  const body = (err.body ?? {}) as Record<string, unknown>;
  switch (err.code) {
    case "app_slug_taken_or_forbidden":
      return {
        title: "That name is taken",
        fix: "App names are shared by everyone on Easier, and someone else has this one. Pick another name.",
        field: "name",
      };
    case "name_held_by_deleted_app":
      return {
        title: "That name belongs to a deleted preview",
        fix: said ?? "A pull request's preview you deleted still holds it, and comes back if the pull request is reopened. Pick another name.",
        field: "name",
      };
    case "name_held_for_review":
      return {
        title: "That name belongs to an app under review",
        fix: said ?? "An app you deleted that Easier is still reviewing holds this name, so it can't be used again until that review is done. Pick another name.",
        field: "name",
      };
    case "name or slug required":
    case "invalid_hostname":
      return {
        title: "That name can't be used",
        fix: "Use at least 3 lowercase letters, digits or dashes, like team-kpi.",
        field: "name",
      };
    case "invalid_github_url":
      return {
        title: "That isn't a GitHub repository address",
        fix: "Paste the address from your browser, like https://github.com/owner/repo.",
        field: "repo",
      };
    case "git_clone_failed":
      return {
        title: "We couldn't download that repository",
        fix: `Check the address, and that the repository is public. For a private one, ${CLI}.`,
        details: said ? [said] : undefined,
        field: "repo",
      };
    case "invalid_branch":
      return { title: "That branch doesn't exist", fix: "Check the branch name, or leave it out to use the default branch.", field: "repo" };
    case "no_deployable_files_in_repo":
      return {
        title: "Nothing to deploy in that repository",
        fix: "It needs your app's files at the top level: an index.html for a website, or for a server a server.ts, an app.py, a package.json with a start script, or a Python file that imports its web framework.",
        field: "repo",
      };
    case "payload_too_large":
      return {
        title: "Too big to upload from the browser",
        fix:
          sent === "zip"
            ? `Make the .zip smaller (up to ${MB(UPLOAD_LIMITS.zipBytes)}) by leaving out what the app doesn't need, or ${CLI}.`
            : `Zip the folder (up to ${MB(UPLOAD_LIMITS.zipBytes)}) and drop the .zip instead, or ${CLI}.`,
        field: "files",
      };
    case "too_many_files":
      return {
        title: "Too many files",
        fix: `Leave out what the app doesn't need to run (downloaded packages, caches, raw media), or ${CLI}.`,
        details: said ? [said] : undefined,
        field: "files",
      };
    case "release_too_large":
      return {
        title: "The app is too large",
        fix: "Leave out big files the app doesn't need (videos, datasets, backups), then deploy again.",
        details: said ? [said] : undefined,
        field: "files",
      };
    case "empty_zip":
      return { title: "That .zip is empty", fix: "Zip the folder that holds your app's files, then drop the new .zip.", field: "files" };
    case "no_deployable_files_in_zip":
      return {
        title: "Nothing in that .zip can be deployed",
        fix: "Check it holds your app's files (for a website, an index.html), not just an empty folder.",
        field: "files",
      };
    case "invalid_zip_archive":
      return {
        title: "We couldn't open that .zip",
        fix: "Make it again with your computer's Compress (Mac) or Send to › Compressed folder (Windows), or drop the folder itself.",
        details: said ? [said] : undefined,
        field: "files",
      };
    case "files map required":
      return { title: "Nothing to deploy", fix: "Choose a folder, files or a .zip with your app in it.", field: "files" };
    case "secret_leak_detected": {
      const findings = Array.isArray(body["findings"]) ? (body["findings"] as { file?: unknown; line?: unknown }[]) : [];
      return {
        title: "Your files contain a password or API key",
        fix: "Delete it from the file below, and add it to the app's Config & secrets after it's deployed instead. Then deploy again. Nothing was published.",
        details: findings
          .filter((f) => typeof f.file === "string")
          .slice(0, 5)
          .map((f) => (typeof f.line === "number" ? `${f.file}, line ${f.line}` : String(f.file))),
        field: "files",
      };
    }
    case "invalid_manifest": {
      // One line per field when the server lists them (`problems`); else its words (a TOML syntax error).
      const problems = Array.isArray(body["problems"]) ? body["problems"].filter((p): p is string => typeof p === "string") : [];
      return {
        title: "easier.toml has a mistake",
        fix: "Fix the easier.toml file (what's wrong is below), or delete it to use the defaults. Then deploy again.",
        details:
          problems.length > 8
            ? [...problems.slice(0, 7), `…and ${problems.length - 7} more`]
            : problems.length > 0
              ? problems
              : said
                ? [said]
                : undefined,
        field: "files",
      };
    }
    case "build_failed":
      return {
        title: "Your app didn't build",
        fix: "Its build stopped with the error below. A missing package or a typo in package.json is the usual cause.",
        details: said ? [said] : undefined,
      };
    case "build_start_failed":
      return { title: "The build couldn't start", fix: "That's on our side. Try again in a minute." };
    case "content_flagged":
      return {
        title: "Our safety scan stopped this release",
        fix: said ?? "Remove the flagged content and deploy again, or contact the Easier team if this is a mistake.",
        details: typeof body["summary"] === "string" ? [`Flagged: ${body["summary"]}`] : undefined,
      };
    case "quota_exceeded":
      return {
        title: "You've reached a limit of your plan",
        fix: said ?? "Delete an app you no longer need, or ask the Easier team for a higher limit.",
        ...(body["upgrade_plan"] === "pro" ? { upgrade: { label: "Upgrade to Pro", href: "/settings#plan" } } : {}),
      };
    case "dynamic_runtime_unavailable":
    case "persistent_storage_unavailable":
    case "websocket_runtime_unavailable":
    case "container_runtime_unavailable":
      return {
        title: "This kind of app can't run here yet",
        fix: said ?? "Deploy a website (HTML, CSS and JavaScript files) instead.",
      };
    case "unsupported_python_dependency":
      return {
        title: "A Python dependency can't be installed from here",
        fix: said ?? "Add a requirements.txt that lists what to install (with its --extra-index-url line for a package index), or bring a Dockerfile.",
      };
    case "upload_timed_out":
      return { title: "The upload took too long", fix: said ?? "Try again, or deploy fewer or smaller files." };
    case "app_not_active":
      return { title: "This app is paused", fix: "Resume it from its page, then deploy again." };
    case "maintenance_hold":
      return { title: "This app is under maintenance", fix: said ?? "Try again once the maintenance is over." };
    case "account_suspended":
      return { title: "Your account is suspended", fix: "You can't deploy until the Easier team lifts it. Contact them to find out why." };
    case "forbidden":
      return {
        title: "You can't deploy to that app",
        fix: "You're not an owner or editor of the app with this name. Pick another name for a new app.",
        field: "name",
      };
  }
  if (err.status === 429) {
    return { title: "Too many deploys in a row", fix: said ?? "Wait a minute, then deploy again." };
  }
  if (err.status >= 500) {
    return {
      title: "Something went wrong on our side",
      fix: `${OUTCOME_UNKNOWN} If it keeps happening, tell the Easier team.`,
    };
  }
  return { title: "The deploy didn't go through", fix: said ?? "Try again in a moment." };
}
