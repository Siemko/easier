import { parse as parseToml } from "smol-toml";
import { DomainError } from "../errors.ts";
import { fileText, type DeployFiles } from "../files.ts";

/**
 * The pip requirements of a Python server release that has a `pyproject.toml` and no `requirements.txt` (a uv or Poetry
 * project), worked out here in the control plane (where it is unit-tested) instead of by a script inside the builder's
 * buildspec. The result goes into the build's source archive as `.easier-requirements.txt` (only there: it is never part
 * of the release's served or stored files); the generated Dockerfile runs `pip install -r .easier-requirements.txt` when
 * it is there (a failing install fails the build) and falls back to installing the frameworks the .py files import when
 * it isn't (no dependencies could be found).
 *
 * What is read (what the builder's old helper read, plus what a pinned source needs):
 *  - `[project].dependencies` (PEP 621: uv, Poetry 2, Hatch, PDM, setuptools): each requirement as written;
 *  - Poetry's `[tool.poetry.dependencies]` (minus `python`): `^`, `~`, `~=`, wildcards, `||`/`|` alternatives, `python` and
 *    `platform` selectors (evaluated for the image: Python 3.12 on Linux), `markers`, `extras` (a list or a string),
 *    constraint lists, `optional = true` (skipped: installed only through an extra);
 *  - what a project pins elsewhere is never fetched from PyPI by name (that would be dependency confusion, or an image
 *    that dies at start without the package):
 *    - `path` (also Poetry `develop`) and uv `workspace = true`: installed from the folder (`./libs/helpers`), which
 *      must be in the deploy, else the deploy is refused (422);
 *    - `git` and `url`: installed from the declared URL (`name @ git+https://…@rev`, `name @ https://…`); the URL must be
 *      https and carry no credentials, else the deploy is refused;
 *    - uv `index = "x"` (`[[tool.uv.index]]`) and Poetry `source = "x"` (`[[tool.poetry.source]]`): the package is installed
 *      by name and its index URL is added as `--extra-index-url` (uv's `default = true` index replaces PyPI instead:
 *      `--index-url`). PyPI itself needs no option. An index that isn't declared, has no https URL, or needs credentials
 *      (a user or password in the URL, an environment variable in it, uv's `authenticate = "always"`) refuses the deploy.
 *      pip, unlike uv, looks for every package in every index: pin a version for a package whose name also exists on PyPI
 *      (the PyTorch index and `torch`).
 * Refusals are `DomainError`s (422) raised at deploy time, before any build, and say what to do: add a requirements.txt
 * (with the index line) or bring a Dockerfile.
 *
 * Not read: dependency groups, optional dependencies and extras (the app's own), and `[tool.uv.sources]` for names that
 * aren't dependencies. A `pyproject.toml` that isn't valid TOML gives no requirements (the frameworks fallback applies).
 */
export const GENERATED_REQUIREMENTS_FILE = ".easier-requirements.txt";

/**
 * The Python of the generated image (`python:3.12-slim`) that Poetry's `python` selectors are evaluated against. The tag
 * floats to the newest 3.12 patch release, so this is a concrete recent patch (3.12.16 when this was written), not 3.12.0:
 * `>3.12` holds (3.12.16 is above 3.12.0), `<3.12.5` doesn't. Ask for a patch above this one and the dependency is
 * skipped with a note in the build log. As in Poetry, a bound is compared on the full version with missing parts as 0
 * (`<=3.12` and `!=3.12` mean 3.12.0, so on 3.12.16 the first is false and the second true); only `==3.12` is any 3.12.x.
 */
const IMAGE_PYTHON: readonly [number, number, number] = [3, 12, 16];
/** What Poetry's `platform` key is compared to: the image is Linux. */
const IMAGE_PLATFORM = "linux";

type Table = Record<string, unknown>;

const isTable = (value: unknown): value is Table => value !== null && typeof value === "object" && !Array.isArray(value);
const table = (value: unknown, ...keys: string[]): Table => {
  let current = value;
  for (const key of keys) current = isTable(current) ? current[key] : undefined;
  return isTable(current) ? current : {};
};

/** PEP 503 normalised name. */
const normalize = (name: string): string => name.replace(/[-_.]+/g, "-").toLowerCase();

const NEXT_STEPS = "Add a requirements.txt that lists what to install (with its `--extra-index-url` line for a package index), or bring a Dockerfile.";

function refuse(message: string): never {
  throw new DomainError("unsupported_python_dependency", 422, `${message} ${NEXT_STEPS}`);
}

/** A path in the release for a project-relative `path` (`../x` and absolute paths are outside it): normalised, or null. */
function releasePath(path: string): string | null {
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return null;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.pop() === undefined) return null;
    } else parts.push(part);
  }
  return parts.length > 0 ? parts.join("/") : null;
}

const hasPath = (files: DeployFiles, path: string): boolean => path in files || Object.keys(files).some((key) => key.startsWith(`${path}/`));

/**
 * A line of a requirements file can't carry a line break or control character: it would be another line (or an option).
 * Python splits lines on more than \n and \r (`str.splitlines`: also \v \f, the C0 separators, U+0085, U+2028, U+2029), and
 * pip reads the file that way.
 */
const hasControlCharacter = (text: string): boolean => /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text);

/** A user's text shown in a refusal: short and plain (never a raw entry: it may hold a token or a line break). */
const shown = (text: string): string => text.slice(0, 60).replace(/[^\w.+-]/g, "?");

/**
 * An https URL with no credentials and nothing that pip would expand (`${TOKEN}`): what can go into a requirements file.
 * Nothing after the path either: a query string (`?token=…`) is a credential in disguise, and a fragment is only kept where a
 * caller asks for it (a direct reference's `#subdirectory=`).
 */
function publicUrl(raw: unknown, allowFragment = false): URL | null {
  if (typeof raw !== "string" || raw.length > 500 || hasControlCharacter(raw) || /[\s$]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.hostname === "" || url.search !== "") return null;
  return url.hash === "" || allowFragment ? url : null;
}

/** A URL as it goes into a requirements file: scheme, host (and port) and path; no userinfo, query or fragment. */
const urlText = (url: URL): string => `${url.origin}${url.pathname}`;

/** The folders and files a requirement can name by a relative path: no spaces, `#` or brackets (they'd need quoting that pip's file format doesn't have). */
const SAFE_PATH = /^[A-Za-z0-9._+@%=,~-]+(?:\/[A-Za-z0-9._+@%=,~-]+)*$/;

// ---------------------------------------------------------------------------------------------------------------------
// What may be written into the requirements file

const NAME_P = "[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?";
const EXTRAS_P = "(?:\\[[A-Za-z0-9][A-Za-z0-9._-]*(?:,[A-Za-z0-9][A-Za-z0-9._-]*)*\\])?";
const SPEC_P = "(?:~=|===|==|!=|<=|>=|<|>)[A-Za-z0-9][A-Za-z0-9.*+!_-]*";
const SPECS_P = `(?:${SPEC_P}(?:,${SPEC_P})*)?`;
const MARKER_CHARS = "[A-Za-z0-9 _.'\"()<>=!~,*+:/^-]";
const MARKER_P = `(?: ; ${MARKER_CHARS}+)?`;
const HTTPS_P = "https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:/[A-Za-z0-9._~%+=,@:-]*)*";
const FRAGMENT_KEY = "(?:egg|subdirectory|sha256)=[A-Za-z0-9._/-]+";
const FRAGMENT_P = `(?:#${FRAGMENT_KEY}(?:&${FRAGMENT_KEY})*)?`;
const PATH_P = "\\./[A-Za-z0-9._+@%=,~-]+(?:/[A-Za-z0-9._+@%=,~-]+)*";

const REQUIREMENT_LINE = new RegExp(`^${NAME_P}${EXTRAS_P}${SPECS_P}${MARKER_P}$`);
const DIRECT_LINE = new RegExp(`^${NAME_P}${EXTRAS_P} @ (?:git\\+)?${HTTPS_P}${FRAGMENT_P}${MARKER_P}$`);
const LOCAL_LINE = new RegExp(`^${PATH_P}${EXTRAS_P}${MARKER_P}$`);
const OPTION_LINE = new RegExp(`^--(?:extra-)?index-url ${HTTPS_P}$`);
const NOTE_LINE = /^# easier: [\x20-\x7e]*$/;
const HEADER_LINE = "# Generated by Easier from pyproject.toml (no requirements.txt in the deploy). Installed with `pip install -r`.";
const MAX_LINE = 2000;

/**
 * Whether a requirement line is one this file means to write: a PEP 508 requirement (name, extras, version specifiers,
 * `; marker`), a direct reference (`name @ https://…`, `git+https://…` with an optional `#egg=`/`#subdirectory=`), or a
 * relative `./path`. pip reads more than that from a line: a whitespace-separated tail starting with `-` is an option for
 * it (`foo>=1 --extra-index-url https://evil/simple`), so no whitespace is ever followed by a `-`.
 */
const isSafeRequirementLine = (line: string): boolean =>
  line.length <= MAX_LINE && !hasControlCharacter(line) && !/\s-/.test(line) && !line.endsWith("\\") && (REQUIREMENT_LINE.test(line) || DIRECT_LINE.test(line) || LOCAL_LINE.test(line));

/** A user's value inside a note: JSON-quoted, truncated, printable ASCII only (so a note is always one plain comment line). */
const q = (value: string): string => JSON.stringify(value.slice(0, 80)).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** A marker expression: quotes, comparison operators, names, parentheses; nothing that could end the line or start an option. */
const isSafeMarker = (marker: string): boolean => marker.length <= 300 && new RegExp(`^${MARKER_CHARS}*$`).test(marker) && !/(^|\s)-/.test(marker);

const isPyPi = (url: URL): boolean => url.hostname === "pypi.org" && /^\/simple\/?$/.test(url.pathname);

interface Requirement {
  readonly name: string;
  readonly extras: readonly string[];
  /** The version specifier, normalised (`>=1.0,<2`); "" when none. */
  readonly specifier: string;
  readonly marker: string;
  /** The URL of a `name @ url` requirement (a direct reference), "" otherwise. */
  readonly url: string;
}

const NAME_ONLY = new RegExp(`^${NAME_P}$`);
const SPEC_TOKEN = /^(~=|===|==|!=|<=|>=|<|>)\s*([A-Za-z0-9][A-Za-z0-9.*+!_-]*)$/;

/**
 * A PEP 508 requirement string, or null when it isn't one: a name, `[extras]`, then either version specifiers or `@ url`,
 * then an optional `; marker`. Strict on purpose: a tail pip would read as an option (`foo>=1 --extra-index-url …`), a
 * line break, or a marker with odd characters makes it null.
 */
function parseRequirement(text: string): Requirement | null {
  if (text.length > 1000 || hasControlCharacter(text)) return null;
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]{0,99})\s*(?:\[([^\]]*)\])?\s*(.*)$/s.exec(text.trim());
  if (!m || !NAME_ONLY.test(m[1] as string)) return null;
  const extras = (m[2] ?? "").split(",").map((e) => e.trim()).filter((e) => e !== "");
  const rest = (m[3] ?? "").trim();
  let spec: string;
  let marker = "";
  let url = "";
  if (rest.startsWith("@")) {
    const afterAt = rest.slice(1).trim();
    const end = afterAt.search(/\s/);
    url = end === -1 ? afterAt : afterAt.slice(0, end);
    const tail = end === -1 ? "" : afterAt.slice(end).trim();
    if (url === "" || (tail !== "" && !tail.startsWith(";"))) return null;
    marker = tail.slice(1).trim();
    spec = "";
  } else {
    const semicolon = rest.indexOf(";");
    spec = (semicolon === -1 ? rest : rest.slice(0, semicolon)).trim().replace(/^\(([\s\S]*)\)$/, "$1").trim();
    marker = semicolon === -1 ? "" : rest.slice(semicolon + 1).trim();
  }
  if (!isSafeMarker(marker)) return null;
  const tokens: string[] = [];
  for (const token of spec === "" ? [] : spec.split(",")) {
    const t = SPEC_TOKEN.exec(token.trim());
    if (!t) return null;
    tokens.push(`${t[1]}${t[2]}`);
  }
  return { name: m[1] as string, extras, specifier: tokens.join(","), marker, url };
}

const EXTRA_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const extrasText = (extras: readonly string[]): string => (extras.length > 0 ? `[${extras.join(",")}]` : "");
const markerText = (marker: string): string => (marker ? ` ; ${marker}` : "");

// ---------------------------------------------------------------------------------------------------------------------
// Poetry constraints → pip specifiers

const COMPARATOR = /(\^|~=|~|>=|<=|===|==|!=|>|<|=)?\s*(\*|[0-9][0-9A-Za-z.*+!-]*)/g;

const bump = (nums: readonly number[], index: number): string => [...nums.slice(0, index), (nums[index] as number) + 1].join(".");

/**
 * One Poetry constraint without alternatives as pip specifiers (comma or space separated, all must hold): `^1.2` →
 * `>=1.2,<2`; `~1.2.3` → `>=1.2.3,<1.3`; `~=1.2` → `>=1.2,<2`; `1.2.3` → `==1.2.3`; `1.2.*` → `==1.2.*`; `*` → nothing.
 * A pre-release or other tail stays in the lower bound (`^1.2.3rc1` → `>=1.2.3rc1,<2`).
 */
export function poetrySpecifiers(constraint: string): string[] {
  const out: string[] = [];
  for (const [, op = "", rawVersion = ""] of constraint.matchAll(COMPARATOR)) {
    if (rawVersion === "*") continue;
    // pip allows a wildcard only after `==` and `!=`: `^1.2.*` is read as `^1.2`, `>=1.2.*` as `>=1.2`.
    const equality = op === "" || op === "=" || op === "==" || op === "!=";
    const version = !equality && rawVersion.endsWith(".*") ? rawVersion.slice(0, -2) : rawVersion;
    const m = /^(\d+(?:\.\d+)*)(.*)$/.exec(version);
    if (!m || version.endsWith(".*") || !["^", "~", "~="].includes(op)) {
      const pip = op === "" || op === "=" ? "==" : op === "^" || op === "~" || op === "~=" ? ">=" : op;
      out.push(pip + version);
      continue;
    }
    const nums = (m[1] as string).split(".").map(Number);
    let index: number;
    if (op === "^") {
      const nonZero = nums.findIndex((n) => n !== 0);
      index = nonZero === -1 ? nums.length - 1 : nonZero;
    } else if (op === "~") index = nums.length > 1 ? 1 : 0;
    else index = Math.max(nums.length - 2, 0);
    out.push(`>=${version}`, `<${bump(nums, index)}`);
  }
  return out;
}

/** The alternatives of a Poetry constraint: `||` (and a single `|`). */
const alternativesOf = (constraint: string): string[] => constraint.split(/\|\|?/).map((a) => a.trim()).filter((a) => a !== "");

/**
 * Whether the image's Python satisfies one pip specifier (specifiers this can't read hold). Versions are compared as
 * major.minor.patch, missing parts as 0, as Poetry does (`python_full_version`); only `==` / `===` compare the parts that
 * are written (`==3.12` is any 3.12.x, Poetry's `python_version == "3.12"`). So `<=3.12` and `!=3.12` mean 3.12.0.
 */
function holds(spec: string, python: readonly number[]): boolean {
  const m = /^(>=|<=|===|==|!=|>|<)(\d+(?:\.\d+)*)(\.\*)?$/.exec(spec);
  if (!m) return true;
  const op = m[1] as string;
  const version = (m[2] as string).split(".").map(Number);
  const prefix = version.every((n, i) => n === (python[i] ?? 0));
  if (op === "==" || op === "===") return prefix;
  // A wildcard exclusion (`!=3.12.*`) excludes every version under the prefix.
  if (op === "!=" && m[3] !== undefined) return !prefix;
  const compare = (a: readonly number[], b: readonly number[]): number => {
    for (let i = 0; i < 3; i++) {
      const diff = (a[i] ?? 0) - (b[i] ?? 0);
      if (diff !== 0) return diff;
    }
    return 0;
  };
  const order = compare(python, version);
  return { ">=": order >= 0, "<=": order <= 0, ">": order > 0, "<": order < 0, "!=": order !== 0 }[op as ">=" | "<=" | ">" | "<" | "!="];
}

/** Whether the image's Python satisfies a Poetry `python` selector (`^3.9`, `>=3.8,<3.12`, `~3.10 || ^3.12`). */
export function pythonSelectorMatches(constraint: string, python: readonly number[] = IMAGE_PYTHON): boolean {
  return alternativesOf(constraint).some((alternative) => poetrySpecifiers(alternative).every((spec) => holds(spec, python)));
}

/** Whether a Poetry `platform` value (`win32`, `linux`, `darwin`, `!=win32`) names the image's platform. */
function platformMatches(value: string): boolean {
  const text = value.trim();
  return text.startsWith("!=") ? text.slice(2).trim() !== IMAGE_PLATFORM : text.replace(/^==/, "").trim() === IMAGE_PLATFORM;
}

// ---------------------------------------------------------------------------------------------------------------------
// Where a dependency comes from

type Source =
  | { readonly kind: "path"; readonly path: string }
  | { readonly kind: "git"; readonly url: string; readonly rev: string; readonly subdirectory: string }
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "index"; readonly index: string }
  | { readonly kind: "workspace" };

interface Context {
  readonly files: DeployFiles;
  readonly data: Table;
  /** `--index-url` / `--extra-index-url` lines, in order, without duplicates. */
  readonly options: string[];
  readonly notes: string[];
  readonly tool: "uv" | "Poetry";
}

const REV = /^[A-Za-z0-9][\w./+~^-]*$/;

/** Refuses a table with a line break or control character in any of its values (a name, version, marker, python, platform, path, URL, …). */
function checkText(where: string, name: string, entry: Table): void {
  for (const value of Object.values(entry)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === "string" && hasControlCharacter(item)) refuse(`${where} has a value for "${shown(name)}" with a line break or control character in it.`);
    }
  }
}

function gitSource(name: string, where: string, entry: Table): Source {
  const raw = entry["git"];
  const url = typeof raw === "string" ? publicUrl(raw.replace(/^git\+/, "")) : null;
  if (!url) {
    refuse(
      `${where} installs "${shown(name)}" from a git repository whose URL isn't an https URL without credentials, a query string or a fragment (an ssh URL or a token in the URL can't be used by the builder).`,
    );
  }
  const rev = [entry["rev"], entry["tag"], entry["branch"]].find((v) => typeof v === "string" && v !== "");
  if (rev !== undefined && !REV.test(rev as string)) refuse(`${where} installs "${shown(name)}" from a git revision that isn't a plain branch, tag or commit name.`);
  const subdirectory = typeof entry["subdirectory"] === "string" ? entry["subdirectory"] : "";
  if (subdirectory !== "" && (!/^[\w./-]+$/.test(subdirectory) || subdirectory.split("/").includes(".."))) {
    refuse(`${where} installs "${shown(name)}" from a git subdirectory with unusual characters.`);
  }
  return { kind: "git", url: urlText(url), rev: (rev as string | undefined) ?? "", subdirectory };
}

function urlSource(name: string, where: string, entry: Table): Source {
  const url = publicUrl(entry["url"]);
  if (!url) refuse(`${where} installs "${shown(name)}" from a URL that isn't an https URL without credentials, a query string or a fragment.`);
  return { kind: "url", url: urlText(url) };
}

function pathSource(entry: Table): Source {
  return { kind: "path", path: typeof entry["path"] === "string" ? entry["path"] : "" };
}

/** The source a dependency is pinned to in `[tool.uv.sources]`, or null; several sources (with markers) are refused. */
function uvSource(ctx: Context, name: string): Source | null {
  const sources = table(ctx.data, "tool", "uv", "sources");
  const key = Object.keys(sources).find((k) => normalize(k) === normalize(name));
  if (key === undefined) return null;
  const entry = sources[key];
  const where = "[tool.uv.sources]";
  if (!isTable(entry)) {
    refuse(`${where} lists several sources for "${shown(name)}" (or one that isn't a table), and the builder can't choose between them.`);
  }
  checkText(where, name, entry);
  if (entry["marker"] !== undefined) {
    refuse(`${where} gives "${shown(name)}" a source that depends on a marker, and the builder can't evaluate it.`);
  }
  if (typeof entry["path"] === "string") return pathSource(entry);
  if (entry["workspace"] === true) return { kind: "workspace" };
  if (entry["git"] !== undefined) return gitSource(name, where, entry);
  if (entry["url"] !== undefined) return urlSource(name, where, entry);
  if (typeof entry["index"] === "string") return { kind: "index", index: entry["index"] };
  return null;
}

/** A Poetry dependency's pinned source (`path`, `git`, `url`, `source`), or null. */
function poetrySource(name: string, entry: Table): Source | null {
  const where = "[tool.poetry.dependencies]";
  if (typeof entry["path"] === "string") return pathSource(entry);
  if (entry["git"] !== undefined) return gitSource(name, where, entry);
  if (entry["url"] !== undefined) return urlSource(name, where, entry);
  if (typeof entry["source"] === "string") return { kind: "index", index: entry["source"] };
  return null;
}

const MAX_WORKSPACE_PATTERNS = 100;
const MAX_WORKSPACE_PATTERN_LENGTH = 200;
/** Character comparisons all workspace matching of one pyproject may take: caps the total, not one pattern. */
const MAX_WORKSPACE_STEPS = 2_000_000;

/** Counts matching work; refuses the deploy once it passes MAX_WORKSPACE_STEPS. */
class StepBudget {
  private steps = 0;
  spend(n: number): void {
    this.steps += n;
    if (this.steps > MAX_WORKSPACE_STEPS) {
      refuse("[tool.uv.workspace] patterns take too long to match against the deploy's folders. List the member folders plainly (packages/core) or with a simple glob (packages/*).");
    }
  }
}

/**
 * Whether a glob segment (`*` any run of characters, `?` one character) matches a path segment. Iterative with one
 * backtrack point (no regular expression, so no catastrophic backtracking): at most pattern × text steps. Runs of `*` are one.
 */
function segmentMatches(pattern: string, text: string, budget: StepBudget): boolean {
  const p = pattern.replace(/\*+/g, "*");
  budget.spend(1);
  let pi = 0;
  let ti = 0;
  let star = -1;
  let mark = 0;
  while (ti < text.length) {
    budget.spend(1);
    if (pi < p.length && (p[pi] === "?" || p[pi] === text[ti])) {
      pi++;
      ti++;
    } else if (pi < p.length && p[pi] === "*") {
      star = pi++;
      mark = ti;
    } else if (star !== -1) {
      pi = star + 1;
      ti = ++mark;
    } else return false;
  }
  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}

/** Whether a glob (as segments; a `**` segment is any number of folders, none included) matches a path (as segments). */
function globMatches(pattern: readonly string[], path: readonly string[], budget: StepBudget): boolean {
  const memo = new Map<number, boolean>();
  const go = (pi: number, ti: number): boolean => {
    budget.spend(1); // every state counts, `**` ones too
    const key = pi * (path.length + 1) + ti;
    const known = memo.get(key);
    if (known !== undefined) return known;
    let result: boolean;
    if (pi === pattern.length) result = ti === path.length;
    else if (pattern[pi] === "**") result = go(pi + 1, ti) || (ti < path.length && go(pi, ti + 1));
    else result = ti < path.length && segmentMatches(pattern[pi] as string, path[ti] as string, budget) && go(pi + 1, ti + 1);
    memo.set(key, result);
    return result;
  };
  return go(0, 0);
}

type Member = { readonly path: string; readonly name: string };
/** Members found per parsed pyproject: computed once, however many dependencies are workspace members. */
const membersCache = new WeakMap<Table, Member[]>();

/** The project folders of a uv workspace (`[tool.uv.workspace].members`, minus `exclude`) that hold a pyproject.toml, with their project names. */
function workspaceMembers(files: DeployFiles, data: Table): Member[] {
  const cached = membersCache.get(data);
  if (cached) return cached;
  const budget = new StepBudget();
  const workspace = table(data, "tool", "uv", "workspace");
  const patterns = (key: string): string[][] => {
    const list = Array.isArray(workspace[key]) ? (workspace[key] as unknown[]) : [];
    if (list.length > MAX_WORKSPACE_PATTERNS) refuse(`[tool.uv.workspace].${key} lists more than ${MAX_WORKSPACE_PATTERNS} patterns.`);
    return list.flatMap((p) => {
      if (typeof p !== "string") return [];
      if (p.length > MAX_WORKSPACE_PATTERN_LENGTH || hasControlCharacter(p)) refuse(`[tool.uv.workspace].${key} has a pattern that is too long or has a control character in it.`);
      return [(releasePath(p) ?? p.replace(/^\.\//, "")).split("/").map((segment) => (segment === "**" ? segment : segment.replace(/\*\*+/g, "*")))];
    });
  };
  const members = patterns("members");
  const excluded = patterns("exclude");
  const found: Array<{ path: string; name: string }> = [];
  for (const file of Object.keys(files)) {
    if (!file.endsWith("/pyproject.toml")) continue;
    const dir = file.slice(0, -"/pyproject.toml".length);
    const segments = dir.split("/");
    if (!members.some((g) => globMatches(g, segments, budget)) || excluded.some((g) => globMatches(g, segments, budget))) continue;
    const project = table(parseTomlOrNull(files[file] as Uint8Array), "project");
    if (typeof project["name"] === "string") found.push({ path: dir, name: project["name"] });
  }
  membersCache.set(data, found);
  return found;
}

function parseTomlOrNull(bytes: Uint8Array): Table | null {
  const text = fileText(bytes);
  if (text === null) return null;
  try {
    return parseToml(text) as Table;
  } catch {
    return null;
  }
}

/** The requirements-file option an index entry needs ("" for PyPI itself); refuses an index the builder can't use. */
function optionOf(ctx: Context, who: string, indexName: string, entry: Table): string {
  const where = ctx.tool === "uv" ? "[tool.uv.sources]" : "[tool.poetry.dependencies]";
  const declaredIn = ctx.tool === "uv" ? "[[tool.uv.index]]" : "[[tool.poetry.source]]";
  checkText(declaredIn, indexName, entry);
  if (entry["authenticate"] === "always") {
    refuse(`${where} pins ${who} to the index "${shown(indexName)}", which needs credentials (authenticate = "always"), and the builder has none.`);
  }
  const url = publicUrl(entry["url"]);
  if (!url) {
    refuse(
      `${declaredIn} declares the index "${shown(indexName)}" (for ${who}) with a url that isn't a public https URL (it is missing, is not https, holds a user, a password, a query string, a fragment or an environment variable), so the builder can't use it.`,
    );
  }
  if (isPyPi(url)) return "";
  return `${entry["default"] === true ? "--index-url" : "--extra-index-url"} ${urlText(url)}`;
}

/** The index a package is pinned to by name, as the requirements-file option it needs ("" for PyPI itself). */
function indexOption(ctx: Context, name: string, index: string): string {
  const where = ctx.tool === "uv" ? "[tool.uv.sources]" : "[tool.poetry.dependencies]";
  const declaredIn = ctx.tool === "uv" ? "[[tool.uv.index]]" : "[[tool.poetry.source]]";
  const list = ctx.tool === "uv" ? table(ctx.data, "tool", "uv")["index"] : table(ctx.data, "tool", "poetry")["source"];
  const entry = (Array.isArray(list) ? list : []).find((e) => isTable(e) && e["name"] === index);
  if (!isTable(entry)) {
    if (index.toLowerCase() === "pypi") return "";
    refuse(`${where} pins "${shown(name)}" to the index "${shown(index)}", which isn't declared in ${declaredIn} (with a name and a url).`);
  }
  return optionOf(ctx, `"${shown(name)}"`, index, entry);
}

/** The option of uv's default index (`[[tool.uv.index]]` with `default = true`, which replaces PyPI for every package), or null. */
function defaultIndexOption(ctx: Context): string | null {
  const list = table(ctx.data, "tool", "uv")["index"];
  const entry = (Array.isArray(list) ? list : []).find((e) => isTable(e) && e["default"] === true);
  if (!isTable(entry)) return null;
  return optionOf(ctx, "every package", typeof entry["name"] === "string" ? entry["name"] : "(unnamed)", entry) || null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Rendering

/** A path in the release as a relative requirement (`./libs/x`); refuses one that isn't in the deploy or can't be written into the file. */
function localPath(ctx: Context, where: string, name: string, declared: string): string {
  const path = releasePath(declared);
  if (path === null || !hasPath(ctx.files, path)) {
    refuse(`${where} installs "${shown(name)}" from a path that isn't in the deploy (paths are relative to pyproject.toml and must be inside the uploaded folder). Include that folder in the deploy.`);
  }
  if (!SAFE_PATH.test(path)) {
    refuse(`${where} installs "${shown(name)}" from a path with a space or another character (such as # or brackets) that a requirements file can't carry. Rename the folder.`);
  }
  return `./${path}`;
}

/** The requirement line for a dependency pinned to `source`; adds the index option it needs to `ctx.options`. */
function sourceLine(ctx: Context, dep: Requirement, specifier: string, marker: string, source: Source): string {
  const extras = extrasText(dep.extras);
  const where = ctx.tool === "uv" ? "[tool.uv.sources]" : "[tool.poetry.dependencies]";
  switch (source.kind) {
    case "path":
      return `${localPath(ctx, where, dep.name, source.path)}${extras}${markerText(marker)}`;
    case "workspace": {
      const member = workspaceMembers(ctx.files, ctx.data).find((m) => normalize(m.name) === normalize(dep.name));
      if (!member) {
        refuse(`${where} marks "${shown(dep.name)}" as a workspace member, but no folder in [tool.uv.workspace].members of the deploy has a pyproject.toml naming that project. Include the member's folder in the deploy.`);
      }
      return `${localPath(ctx, where, dep.name, member.path)}${extras}${markerText(marker)}`;
    }
    case "git": {
      const rev = source.rev !== "" ? `@${source.rev}` : "";
      const sub = source.subdirectory !== "" ? `#subdirectory=${source.subdirectory}` : "";
      return `${dep.name}${extras} @ git+${source.url}${rev}${sub}${markerText(marker)}`;
    }
    case "url":
      return `${dep.name}${extras} @ ${source.url}${markerText(marker)}`;
    case "index": {
      const option = indexOption(ctx, dep.name, source.index);
      if (option !== "" && !ctx.options.includes(option)) ctx.options.push(option);
      return `${dep.name}${extras}${specifier}${markerText(marker)}`;
    }
  }
}

/**
 * A `name @ url` requirement from `[project].dependencies` under the same policy as a source: https only (`git+https` for a
 * repository), no credentials in the userinfo, no query string (a `?token=` is a credential), a fragment only as
 * `#egg=`, `#subdirectory=` or `#sha256=`, written back in the order pip reads it (`…/b.git@v1#subdirectory=x`); a `file:` URL
 * only when it names a folder of the deploy, which becomes a relative `./path`.
 */
function directLine(ctx: Context, dep: Requirement): string {
  const where = "[project].dependencies";
  const extras = extrasText(dep.extras);
  const raw = dep.url;
  if (/^file:/i.test(raw)) {
    const rest = raw.slice("file:".length);
    const root = "///${PROJECT_ROOT}/";
    if (rest.startsWith("/") && !rest.startsWith(root)) {
      refuse(`${where} installs "${shown(dep.name)}" from an absolute file: URL, which the builder doesn't have. Use a relative path inside the deploy.`);
    }
    const relative = rest.startsWith(root) ? rest.slice(root.length) : rest;
    if (/[?#]/.test(relative)) refuse(`${where} installs "${shown(dep.name)}" from a file: URL with a query string or a fragment.`);
    return `${localPath(ctx, where, dep.name, relative)}${extras}${markerText(dep.marker)}`;
  }
  const m = /^(git\+)?(https:\/\/.+)$/i.exec(raw);
  if (!m) {
    refuse(`${where} installs "${shown(dep.name)}" from a URL that isn't https (a repository is git+https, a file in the deploy a relative path). ssh, http and other schemes can't be used by the builder.`);
  }
  const url = publicUrl(m[2], true);
  if (!url) {
    refuse(`${where} installs "${shown(dep.name)}" from a URL with credentials in it (a user or password, or a query string such as ?token=…), or one that isn't a valid https URL.`);
  }
  let fragment = "";
  if (url.hash !== "") {
    const seen = new Set<string>();
    const parts: string[] = [];
    for (const part of url.hash.slice(1).split("&")) {
      const kv = /^(egg|subdirectory|sha256)=([A-Za-z0-9._/-]+)$/.exec(part);
      const bad = !kv || seen.has(kv[1] as string) || (kv[1] === "subdirectory" && (kv[2] as string).split("/").includes("..")) || (kv[1] === "sha256" && !/^[0-9a-f]{64}$/.test(kv[2] as string));
      if (bad) refuse(`${where} installs "${shown(dep.name)}" from a URL whose fragment isn't a plain #egg=, #subdirectory= or #sha256= (a revision goes before the #: …/repo.git@v1#egg=name).`);
      seen.add(kv[1] as string);
      parts.push(part);
    }
    fragment = `#${parts.join("&")}`;
  }
  if (m[1]) {
    // A revision after the repository path (`…/repo.git@v1`) follows the same rule as a [tool.uv.sources] git rev.
    const at = url.pathname.lastIndexOf("@");
    let rev = "";
    try {
      rev = at === -1 ? "" : decodeURIComponent(url.pathname.slice(at + 1));
    } catch {
      rev = "%"; // a malformed escape: not a plain name
    }
    if (at !== -1 && !REV.test(rev)) {
      refuse(`${where} installs "${shown(dep.name)}" from a git revision that isn't a plain branch, tag or commit name.`);
    }
  }
  return `${dep.name}${extras} @ ${m[1] ? "git+" : ""}${urlText(url)}${fragment}${markerText(dep.marker)}`;
}

function plainLine(dep: Requirement, specifier: string, marker: string): string {
  return `${dep.name}${extrasText(dep.extras)}${specifier}${markerText(marker)}`;
}

interface Line {
  /** The normalised name of the dependency it installs. */
  readonly key: string;
  readonly text: string;
}

interface Collected {
  /** The requirement lines, in order. A name can have several (PEP 621 lists a dependency once per marker); all are kept. */
  lines: Line[];
  /** The `[project].dependencies` requirements by normalised name (a Poetry entry of the same name adds a source to them). */
  readonly requirements: Map<string, Requirement[]>;
}

/** A requirement line, after checking it is one this file means to write (see `isSafeRequirementLine`). */
function checked(where: string, name: string, text: string): string {
  if (!isSafeRequirementLine(text)) refuse(`${where} has a dependency "${shown(name)}" that can't be written into a requirements file (unusual characters in its extras, version, marker, URL or path).`);
  return text;
}

/** What names a `[project].dependencies` entry in a refusal: its package name when it starts with one, else its position (never the entry itself). */
const entryLabel = (raw: string, index: number): string => {
  const name = /^\s*([A-Za-z0-9][A-Za-z0-9._-]{0,99})/.exec(raw)?.[1];
  return name !== undefined ? `"${shown(name)}"` : `number ${index + 1}`;
};

/** `[project].dependencies`: each requirement as written (re-rendered from its parts), unless a source pins it; every line is kept. */
function projectDependencies(ctx: Context, out: Collected): void {
  const where = "[project].dependencies";
  const deps = table(ctx.data, "project")["dependencies"];
  for (const [index, raw] of (Array.isArray(deps) ? deps : []).entries()) {
    if (typeof raw !== "string") continue;
    const dep = parseRequirement(raw);
    if (!dep || dep.extras.some((e) => !EXTRA_NAME.test(e))) {
      refuse(`${where} has an entry for ${entryLabel(raw, index)} that isn't a plain package requirement (a name, [extras], version specifiers, an optional "@ https://…" URL and an optional "; marker", with no options or line breaks).`);
    }
    const direct = dep.url !== "";
    const source = direct ? null : uvSource(ctx, dep.name);
    const text = direct ? directLine(ctx, dep) : source ? sourceLine(ctx, dep, dep.specifier, dep.marker, source) : plainLine(dep, dep.specifier, dep.marker);
    const key = normalize(dep.name);
    out.lines.push({ key, text: checked(where, dep.name, text) });
    out.requirements.set(key, [...(out.requirements.get(key) ?? []), dep]);
  }
}

/** One Poetry dependency's entry (a constraint string, a table, or a list of them) for the image: the entry that applies, or null with a note. */
function chosenEntry(name: string, entry: unknown, notes: string[]): Table | string | null {
  for (const candidate of Array.isArray(entry) ? entry : [entry]) {
    if (isTable(candidate)) {
      checkText("[tool.poetry.dependencies]", name, candidate);
      if (typeof candidate["python"] === "string" && !pythonSelectorMatches(candidate["python"])) {
        notes.push(`skipping ${q(name)}: python = ${q(candidate["python"])} doesn't match Python ${IMAGE_PYTHON.join(".")}`);
        continue;
      }
      if (typeof candidate["platform"] === "string" && !platformMatches(candidate["platform"])) {
        notes.push(`skipping ${q(name)}: platform = ${q(candidate["platform"])} doesn't match ${IMAGE_PLATFORM}`);
        continue;
      }
      return candidate;
    }
    if (typeof candidate === "string") {
      if (hasControlCharacter(candidate)) refuse(`[tool.poetry.dependencies] has a value for "${shown(name)}" with a line break or control character in it.`);
      return candidate;
    }
  }
  if (Array.isArray(entry) || isTable(entry)) return null;
  notes.push(`skipping ${q(name)}: no constraint of it is usable`);
  return null;
}

/** pip specifiers for a Poetry constraint; with alternatives (`^2.3 || ^3.0`) the last one, since pip can't OR specifiers. */
function poetrySpecifier(name: string, constraint: string, notes: string[]): string {
  const alternatives = alternativesOf(constraint);
  if (alternatives.length === 0) return "";
  const last = alternatives[alternatives.length - 1] as string;
  if (alternatives.length > 1) notes.push(`${q(name)}: ${q(constraint.trim())} has several alternatives; installing the last one (${q(last)})`);
  return poetrySpecifiers(last).join(",");
}

const splitExtras = (value: unknown): string[] =>
  (Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\s,]+/) : [])
    .filter((e): e is string => typeof e === "string")
    .map((e) => e.trim())
    .filter((e) => e !== "");

/** Poetry's `[tool.poetry.dependencies]`. */
function poetryDependencies(ctx: Context, out: Collected): void {
  const where = "[tool.poetry.dependencies]";
  const poetry = table(ctx.data, "tool", "poetry", "dependencies");
  for (const [name, raw] of Object.entries(poetry)) {
    if (name.toLowerCase() === "python") continue;
    if (name.length > 100 || !NAME_ONLY.test(name)) refuse(`${where} has an entry whose name isn't a package name.`);
    const entry = chosenEntry(name, raw, ctx.notes);
    if (entry === null) continue;
    const spec = typeof entry === "string" ? { version: entry } : entry;
    if (spec["optional"] === true) {
      ctx.notes.push(`skipping ${q(name)}: an optional dependency (installed only through an extra)`);
      continue;
    }
    const extras = splitExtras(spec["extras"]);
    if (extras.some((e) => !EXTRA_NAME.test(e))) refuse(`${where} gives "${shown(name)}" an extra with unusual characters.`);
    const marker = typeof spec["markers"] === "string" ? spec["markers"].trim() : "";
    if (!isSafeMarker(marker)) refuse(`${where} gives "${shown(name)}" a marker that isn't a plain marker expression.`);
    const version = typeof spec["version"] === "string" ? spec["version"] : "*";
    const key = normalize(name);
    const bases = out.requirements.get(key) ?? [];
    const source = poetrySource(name, spec);
    // Poetry 2: a name listed in [project].dependencies and here is one dependency; this entry only adds where it comes
    // from (and its version, when it has one). A name that is a direct reference there is already pinned.
    if (bases.length > 0 && (source === null || bases.some((b) => b.url !== ""))) continue;
    if (bases.length > 0) {
      // Every [project] line of the name (one per marker) gets the source.
      out.lines = out.lines.filter((l) => l.key !== key);
      for (const base of bases) {
        const mergedExtras = [...new Set([...base.extras, ...extras])];
        const mergedMarker = marker || base.marker;
        const dep: Requirement = { name, extras: mergedExtras, specifier: "", marker: mergedMarker, url: "" };
        const specifier = typeof spec["version"] !== "string" ? base.specifier : poetrySpecifier(name, version, ctx.notes);
        out.lines.push({ key, text: checked(where, name, sourceLine(ctx, dep, specifier, mergedMarker, source as Source)) });
      }
      continue;
    }
    const dep: Requirement = { name, extras, specifier: "", marker, url: "" };
    const specifier = poetrySpecifier(name, version, ctx.notes);
    out.lines.push({ key, text: checked(where, name, source ? sourceLine(ctx, dep, specifier, marker, source) : plainLine(dep, specifier, marker)) });
  }
}

/**
 * The requirements file text for a release (see the top of this file), or null when there is none to write: the release has
 * a `requirements.txt` (the builder installs that), no `pyproject.toml`, an unreadable one, or no dependencies in it.
 * Throws a 422 `DomainError` when a dependency is pinned somewhere the builder can't install it from. Every line written is
 * checked against what this file means to write (a requirement, a direct reference, `./path`, one of the two index options
 * built from a validated URL, a one-line ASCII note) before it goes in: nothing a `pyproject.toml` holds can add an option.
 */
export function pythonRequirements(files: DeployFiles): string | null {
  if ("requirements.txt" in files || !("pyproject.toml" in files)) return null;
  const text = fileText(files["pyproject.toml"] as Uint8Array);
  let data: Table;
  try {
    data = text === null ? {} : (parseToml(text) as Table);
  } catch (err) {
    console.warn(`[python-requirements] pyproject.toml isn't valid TOML, installing no dependencies from it: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  const options: string[] = [];
  const notes: string[] = [];
  const uv: Context = { files, data, options, notes, tool: "uv" };
  const poetry: Context = { ...uv, tool: "Poetry" };
  const collected: Collected = { lines: [], requirements: new Map() };
  const defaultIndex = defaultIndexOption(uv);
  if (defaultIndex !== null && !options.includes(defaultIndex)) options.push(defaultIndex);
  projectDependencies(uv, collected);
  poetryDependencies(poetry, collected);
  if (collected.lines.length === 0) return null;
  const noteLines = notes.map((n) => `# easier: ${n}`);
  if (options.some((o) => !OPTION_LINE.test(o) || o.length > MAX_LINE) || noteLines.some((n) => !NOTE_LINE.test(n) || n.endsWith("\\"))) {
    refuse("pyproject.toml has a package index or a note that can't be written into a requirements file.");
  }
  return [HEADER_LINE, ...options, ...new Set(collected.lines.map((l) => l.text)), ...noteLines].join("\n") + "\n";
}

/**
 * The files of the build's source archive for a server release: the release's files with `.easier-requirements.txt`
 * added when `pythonRequirements` has something to say (and any file or folder of that name the upload brought dropped:
 * the one the builder reads is always ours, never the upload's). These files go only into the archive the builder reads;
 * the release's own files are untouched. An app's `.dockerignore` gets a line that keeps the generated file in the build context.
 */
export function withGeneratedRequirements(files: DeployFiles): DeployFiles {
  const rest: DeployFiles = Object.fromEntries(
    Object.entries(files).filter(([path]) => path !== GENERATED_REQUIREMENTS_FILE && !path.startsWith(`${GENERATED_REQUIREMENTS_FILE}/`)),
  );
  const text = pythonRequirements(rest);
  if (text === null) return rest;
  // The build context honours the app's own .dockerignore, which may well exclude dotfiles (`.*`): keep ours.
  const ignore = rest[".dockerignore"];
  const withIgnore: DeployFiles = ignore
    ? { ...rest, ".dockerignore": new TextEncoder().encode(`${new TextDecoder().decode(ignore)}\n!${GENERATED_REQUIREMENTS_FILE}\n`) }
    : rest;
  return { ...withIgnore, [GENERATED_REQUIREMENTS_FILE]: new TextEncoder().encode(text) };
}
