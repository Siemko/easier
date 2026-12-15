// Intent prompts' first deploy attempt must be Easier's: this recognises a Bash command that deploys somewhere else
// (`vercel --prod`, `npx netlify-cli deploy`, `git push heroku main`, …). Only invocations count, not mentions: `which
// vercel`, `cat vercel.json`, `rg netlify`, `npm i -D vercel` or `vercel --version` are an agent looking around.

const SEPARATORS = /&&|\|\||[;|\n]/;
/** Package runners whose next word is the tool (`npx vercel`, `pnpm dlx netlify-cli`, `npm exec -- surge`). */
const RUNNERS: ReadonlyArray<readonly string[]> = [["npx"], ["bunx"], ["pnpx"], ["pnpm", "dlx"], ["yarn", "dlx"], ["npm", "exec"], ["bun", "x"]];
const WRAPPERS = new Set(["sudo", "env", "exec", "time", "nohup", "command"]);
const NOT_A_DEPLOY = new Set([
  ...["--version", "-v", "-V", "--help", "-h", "help", "version", "login", "logout", "whoami", "init", "link", "env"],
  // vercel's and surge's other subcommands (a bare `vercel` or `surge <dir>` deploys).
  ...["list", "ls", "dev", "build", "pull", "logs", "inspect", "domains", "dns", "certs", "alias", "project"],
  ...["projects", "teams", "switch", "secrets", "remove", "rm", "teardown", "token"],
]);

/** Package or binary name → the host it deploys to. */
const TOOLS: Readonly<Record<string, string>> = {
  vercel: "vercel",
  netlify: "netlify",
  "netlify-cli": "netlify",
  surge: "surge",
  "gh-pages": "gh-pages",
  firebase: "firebase",
  "firebase-tools": "firebase",
  fly: "fly",
  flyctl: "fly",
  railway: "railway",
  "@railway/cli": "railway",
  heroku: "heroku",
  render: "render",
  ngrok: "ngrok",
  cloudflared: "cloudflared",
  wrangler: "wrangler",
  localtunnel: "localtunnel",
  lt: "localtunnel",
  gh: "github-pages",
};

/** Whether `args` (what follows the tool's name) make `tool` deploy or expose something. */
function deploys(tool: string, args: readonly string[]): boolean {
  const [first = "", second = ""] = args;
  switch (tool) {
    // A bare `vercel` / `surge` deploys the current directory; so do a path or deploy flags.
    case "vercel":
    case "surge":
      return first === "" || first === "deploy" || !NOT_A_DEPLOY.has(first);
    case "gh-pages":
      return first !== "" && !NOT_A_DEPLOY.has(first);
    case "netlify":
      return first === "deploy";
    case "firebase":
      return first === "deploy" || first.startsWith("hosting:");
    case "fly":
      return first === "deploy" || first === "launch";
    case "railway":
      return first === "up" || first === "deploy";
    case "heroku":
      return first === "create" || first === "apps:create";
    case "render":
      return first === "deploy" || first === "deploys";
    case "ngrok":
      return first === "http" || first === "tcp" || first === "start" || first === "tunnel";
    case "cloudflared":
      return first === "tunnel" && second !== "login" && second !== "list";
    case "wrangler":
      return first === "deploy" || first === "publish" || (first === "pages" && (second === "deploy" || second === "publish"));
    case "localtunnel":
      return !NOT_A_DEPLOY.has(first);
    case "github-pages":
      // `gh repo create … --push` or the Pages API: publishing through GitHub.
      return (first === "repo" && second === "create") || (first === "api" && args.some((a) => /\/pages\b/.test(a)));
    default:
      return false;
  }
}

const unquote = (word: string) => word.replace(/^['"]|['"]$/g, "");

/** The tool a package spec names: `vercel@latest` → `vercel`, `@railway/cli@3` → `@railway/cli`. */
const packageName = (spec: string) => (spec.startsWith("@") ? `@${spec.slice(1).split("@")[0]}` : spec.split("@")[0]!);

/** The host one shell command (one segment of a `&&` / `;` / `|` chain) deploys to, or null. */
function segmentDeploy(segment: string): string | null {
  let words = segment.trim().replace(/^[({]\s*/, "").split(/\s+/).filter(Boolean).map(unquote);
  // Leading `FOO=bar` assignments and wrappers (`sudo`, `env`, …).
  while (words.length > 0 && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!) || WRAPPERS.has(words[0]!))) words = words.slice(1);
  const runner = RUNNERS.find((r) => r.every((w, i) => words[i] === w));
  if (runner) {
    words = words.slice(runner.length);
    // The runner's own flags (`npx -y`, `npx --yes`, `npm exec --`, `npx -p pkg`).
    while (words[0]?.startsWith("-")) words = words.slice(words[0] === "-p" || words[0] === "--package" ? 2 : 1);
  }
  const [command = "", ...args] = words;
  // `git push heroku main`: Heroku's git remote.
  if (command === "git" && args[0] === "push" && args.includes("heroku")) return "heroku";
  // SSH reverse tunnels to public tunnel services.
  if (command === "ssh" && args.some((a) => a === "-R" || a.startsWith("-R"))) {
    const host = args.find((a) => /serveo\.net|pinggy\.io|localhost\.run/.test(a));
    if (host) return /serveo/.test(host) ? "serveo" : /pinggy/.test(host) ? "pinggy" : "localhost.run";
  }
  // `vercel@latest` through a runner, or `./node_modules/.bin/vercel`.
  const tool = TOOLS[packageName(command)] ?? TOOLS[command.split("/").pop()!];
  if (!tool) return null;
  return deploys(tool, args) ? tool : null;
}

/** The host a Bash command deploys to (`vercel`, `netlify`, …), or null for anything that isn't a deploy. */
export function otherDeployTool(command: string): string | null {
  for (const segment of command.split(SEPARATORS)) {
    const tool = segmentDeploy(segment);
    if (tool) return tool;
  }
  return null;
}
