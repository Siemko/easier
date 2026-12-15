// Intent prompts' first deploy attempt must be Easier's: this recognises a Bash command that deploys somewhere else
// (`vercel --prod`, `npx netlify-cli deploy`, `git push heroku main`, …). Only invocations count, not mentions: `which
// vercel`, `cat vercel.json`, `rg netlify`, `npm i -D vercel` or `vercel --version` are an agent looking around.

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

/**
 * A command split into the commands the shell would run: on `;`, `&&`, `||`, `|` and newlines, but not inside single
 * or double quotes (`printf "a; vercel --prod"`) and not inside heredoc bodies (`cat <<EOF … EOF`, `<<-EOF`, quoted
 * delimiters), which are data. Quotes are kept in the segments. A `#` that starts a word (`# Don't…`, `a; # note`)
 * begins a comment, skipped to the end of its line so an apostrophe or `<<EOF` in it can't open a quote or heredoc;
 * inside a word (`foo#bar`, `${#x}`) it is an ordinary character.
 */
export function shellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  /** Heredocs opened on the current line, whose bodies start after its newline: delimiter, and whether `<<-`. */
  let heredocs: Array<{ readonly delimiter: string; readonly stripTabs: boolean }> = [];
  const flush = () => {
    segments.push(current);
    current = "";
  };
  let i = 0;
  /** Whether `command[i]` would start a new word: after an unquoted, unescaped metacharacter or at the start. */
  let wordStart = true;
  while (i < command.length) {
    const ch = command[i]!;
    const startsWord: boolean = wordStart;
    wordStart = false;
    if (ch === "#" && startsWord) {
      // A comment, to (not through) the newline, so heredocs opened earlier on the line still take their bodies.
      const end = command.indexOf("\n", i);
      i = end < 0 ? command.length : end;
    } else if (ch === "\\" && command[i + 1] === "\n") {
      // A line continuation: the shell removes it, so the command goes on and whether a word starts is unchanged.
      i += 2;
      wordStart = startsWord;
    } else if (ch === "\\") {
      current += command.slice(i, i + 2);
      i += 2;
    } else if (ch === "'" || ch === '"') {
      // To the closing quote (a double-quoted string can escape it).
      let j = i + 1;
      while (j < command.length && command[j] !== ch) j += ch === '"' && command[j] === "\\" ? 2 : 1;
      current += command.slice(i, j + 1);
      i = j + 1;
    } else if (command.startsWith("<<<", i)) {
      // A here-string, not a heredoc.
      current += "<<<";
      i += 3;
      wordStart = true;
    } else if (command.startsWith("<<", i)) {
      // A heredoc: `<<` or `<<-`, then a delimiter word, maybe quoted (`'EOF'`, `"EOF"`, `\EOF`).
      const m = /^<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([^\s;&|<>()]+))/.exec(command.slice(i));
      if (!m) {
        current += "<<";
        i += 2;
        wordStart = true;
        continue;
      }
      heredocs.push({ delimiter: m[2] ?? m[3] ?? m[4] ?? "", stripTabs: m[1] === "-" });
      current += m[0];
      i += m[0].length;
    } else if (ch === "\n") {
      flush();
      i += 1;
      // Skip each pending heredoc's body, through its delimiter line.
      for (const { delimiter, stripTabs } of heredocs) {
        while (i < command.length) {
          const end = command.indexOf("\n", i);
          const line = command.slice(i, end < 0 ? command.length : end);
          i = end < 0 ? command.length : end + 1;
          if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
        }
      }
      heredocs = [];
      wordStart = true;
    } else if (ch === ";" || ch === "|" || (ch === "&" && command[i + 1] === "&")) {
      flush();
      i += (ch === "|" && command[i + 1] === "|") || ch === "&" ? 2 : 1;
      wordStart = true;
    } else {
      current += ch;
      i += 1;
      wordStart = /[\s&()<>]/.test(ch);
    }
  }
  flush();
  return segments;
}

/** The host a Bash command deploys to (`vercel`, `netlify`, …), or null for anything that isn't a deploy. */
export function otherDeployTool(command: string): string | null {
  for (const segment of shellSegments(command)) {
    const tool = segmentDeploy(segment);
    if (tool) return tool;
  }
  return null;
}
