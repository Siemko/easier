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

/** The Python of the generated image (`python:3.12-slim`): what Poetry's `python` selectors are evaluated against, on major.minor. */
const IMAGE_PYTHON: readonly [number, number] = [3, 12];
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

/** A line of a requirements file can't carry a newline or control character: it would be another line (or an option). */
const hasControlCharacter = (text: string): boolean => /[\u0000-\u001f\u007f]/.test(text);

/** An https URL with no credentials and nothing that pip would expand (`${TOKEN}`): what can go into a requirements file. */
function publicUrl(raw: unknown): URL | null {
  if (typeof raw !== "string" || hasControlCharacter(raw) || /[\s$]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return url.protocol === "https:" && url.username === "" && url.password === "" && url.hostname !== "" ? url : null;
}

const isPyPi = (url: URL): boolean => url.hostname === "pypi.org" && /^\/simple\/?$/.test(url.pathname);

interface Requirement {
  readonly name: string;
  readonly extras: readonly string[];
  /** The version specifier as written (`>=1.0,<2`), without parentheses; "" when none. */
  readonly specifier: string;
  readonly marker: string;
  /** A `name @ url` requirement: already a direct reference, used as written. */
  readonly direct: boolean;
}

const REQUIREMENT = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[([^\]]*)\])?\s*([\s\S]*)$/;

/** A PEP 508 requirement string, or null when it doesn't start with a package name. */
function parseRequirement(text: string): Requirement | null {
  const m = REQUIREMENT.exec(text.trim());
  if (!m) return null;
  const rest = m[3] ?? "";
  const semicolon = rest.indexOf(";");
  const spec = (semicolon === -1 ? rest : rest.slice(0, semicolon)).trim();
  const marker = semicolon === -1 ? "" : rest.slice(semicolon + 1).trim();
  const extras = (m[2] ?? "").split(",").map((e) => e.trim()).filter((e) => e !== "");
  return {
    name: m[1] as string,
    extras,
    specifier: spec.replace(/^\(([\s\S]*)\)$/, "$1").trim(),
    marker,
    direct: spec.startsWith("@"),
  };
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
  for (const [, op = "", version = ""] of constraint.matchAll(COMPARATOR)) {
    if (version === "*") continue;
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

/** Whether `[major, minor]` satisfies one pip specifier on major.minor (specifiers this can't read hold). */
function holds(spec: string, python: readonly [number, number]): boolean {
  const m = /^(>=|<=|===|==|!=|>|<)(\d+(?:\.\d+)*)(?:\.\*)?$/.exec(spec);
  if (!m) return true;
  const op = m[1] as string;
  const version = (m[2] as string).split(".").map(Number);
  const compared = [version[0] ?? 0, version[1] ?? 0] as const;
  if (op === "==" || op === "===" || op === "!=") {
    const same = version.slice(0, 2).every((n, i) => n === python[i]);
    return op === "!=" ? !same : same;
  }
  const order = python[0] - compared[0] || python[1] - compared[1];
  return { ">=": order >= 0, "<=": order <= 0, ">": order > 0, "<": order < 0 }[op as ">=" | "<=" | ">" | "<"];
}

/** Whether the image's Python satisfies a Poetry `python` selector (`^3.9`, `>=3.8,<3.12`, `~3.10 || ^3.12`). */
export function pythonSelectorMatches(constraint: string, python: readonly [number, number] = IMAGE_PYTHON): boolean {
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
  | { readonly kind: "path"; readonly path: string; readonly declared: string }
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

function gitSource(name: string, where: string, entry: Table): Source {
  const raw = entry["git"];
  const url = typeof raw === "string" ? publicUrl(raw.replace(/^git\+/, "")) : null;
  if (!url) {
    refuse(`${where} installs "${name}" from a git repository whose URL isn't an https URL without credentials (an ssh URL or a token in the URL can't be used by the builder).`);
  }
  const rev = [entry["rev"], entry["tag"], entry["branch"]].find((v) => typeof v === "string" && v !== "");
  if (rev !== undefined && !REV.test(rev as string)) refuse(`${where} installs "${name}" from a git revision that isn't a plain branch, tag or commit name.`);
  const subdirectory = typeof entry["subdirectory"] === "string" ? entry["subdirectory"] : "";
  if (subdirectory !== "" && !/^[\w./-]+$/.test(subdirectory)) refuse(`${where} installs "${name}" from a git subdirectory with unusual characters.`);
  return { kind: "git", url: url.toString(), rev: (rev as string | undefined) ?? "", subdirectory };
}

function urlSource(name: string, where: string, entry: Table): Source {
  const url = publicUrl(entry["url"]);
  if (!url) refuse(`${where} installs "${name}" from a URL that isn't an https URL without credentials.`);
  return { kind: "url", url: url.toString() };
}

function pathSource(name: string, where: string, entry: Table): Source {
  const declared = typeof entry["path"] === "string" ? entry["path"] : "";
  return { kind: "path", path: declared, declared };
}

/** The source a dependency is pinned to in `[tool.uv.sources]`, or null; several sources (with markers) are refused. */
function uvSource(ctx: Context, name: string): Source | null {
  const sources = table(ctx.data, "tool", "uv", "sources");
  const key = Object.keys(sources).find((k) => normalize(k) === normalize(name));
  if (key === undefined) return null;
  const entry = sources[key];
  const where = "[tool.uv.sources]";
  if (!isTable(entry)) {
    refuse(`${where} lists several sources for "${name}" (or one that isn't a table), and the builder can't choose between them.`);
  }
  if (entry["marker"] !== undefined) {
    refuse(`${where} gives "${name}" a source that depends on a marker, and the builder can't evaluate it.`);
  }
  if (typeof entry["path"] === "string") return pathSource(name, where, entry);
  if (entry["workspace"] === true) return { kind: "workspace" };
  if (entry["git"] !== undefined) return gitSource(name, where, entry);
  if (entry["url"] !== undefined) return urlSource(name, where, entry);
  if (typeof entry["index"] === "string") return { kind: "index", index: entry["index"] };
  return null;
}

/** A Poetry dependency's pinned source (`path`, `git`, `url`, `source`), or null. */
function poetrySource(name: string, entry: Table): Source | null {
  const where = "[tool.poetry.dependencies]";
  if (typeof entry["path"] === "string") return pathSource(name, where, entry);
  if (entry["git"] !== undefined) return gitSource(name, where, entry);
  if (entry["url"] !== undefined) return urlSource(name, where, entry);
  if (typeof entry["source"] === "string") return { kind: "index", index: entry["source"] };
  return null;
}

/** The project folders of a uv workspace (`[tool.uv.workspace].members`, minus `exclude`) that hold a pyproject.toml, with their project names. */
function workspaceMembers(files: DeployFiles, data: Table): Array<{ readonly path: string; readonly name: string }> {
  const workspace = table(data, "tool", "uv", "workspace");
  const patterns = (value: unknown): RegExp[] =>
    (Array.isArray(value) ? value : []).flatMap((p) =>
      typeof p === "string" ? [globToRegExp(releasePath(p) ?? p.replace(/^\.\//, ""))] : [],
    );
  const members = patterns(workspace["members"]);
  const excluded = patterns(workspace["exclude"]);
  const found: Array<{ path: string; name: string }> = [];
  for (const file of Object.keys(files)) {
    if (!file.endsWith("/pyproject.toml")) continue;
    const dir = file.slice(0, -"/pyproject.toml".length);
    if (!members.some((r) => r.test(dir)) || excluded.some((r) => r.test(dir))) continue;
    const project = table(parseTomlOrNull(files[file] as Uint8Array), "project");
    if (typeof project["name"] === "string") found.push({ path: dir, name: project["name"] });
  }
  return found;
}

function globToRegExp(glob: string): RegExp {
  const source = glob
    .split(/(\*\*|\*|\?)/)
    .map((part) => (part === "**" ? ".*" : part === "*" ? "[^/]*" : part === "?" ? "[^/]" : part.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${source}$`);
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
  if (entry["authenticate"] === "always") {
    refuse(`${where} pins ${who} to the index "${indexName}", which needs credentials (authenticate = "always"), and the builder has none.`);
  }
  const url = publicUrl(entry["url"]);
  if (!url) {
    refuse(
      `${declaredIn} declares the index "${indexName}" (for ${who}) with a url that isn't a public https URL (it is missing, is not https, holds a user or password, or an environment variable), so the builder can't use it.`,
    );
  }
  if (isPyPi(url)) return "";
  return `${entry["default"] === true ? "--index-url" : "--extra-index-url"} ${url.toString()}`;
}

/** The index a package is pinned to by name, as the requirements-file option it needs ("" for PyPI itself). */
function indexOption(ctx: Context, name: string, index: string): string {
  const where = ctx.tool === "uv" ? "[tool.uv.sources]" : "[tool.poetry.dependencies]";
  const declaredIn = ctx.tool === "uv" ? "[[tool.uv.index]]" : "[[tool.poetry.source]]";
  const list = ctx.tool === "uv" ? table(ctx.data, "tool", "uv")["index"] : table(ctx.data, "tool", "poetry")["source"];
  const entry = (Array.isArray(list) ? list : []).find((e) => isTable(e) && e["name"] === index);
  if (!isTable(entry)) {
    if (index.toLowerCase() === "pypi") return "";
    refuse(`${where} pins "${name}" to the index "${index}", which isn't declared in ${declaredIn} (with a name and a url).`);
  }
  return optionOf(ctx, `"${name}"`, index, entry);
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

/** The requirement line for a dependency pinned to `source`; adds the index option it needs to `ctx.options`. */
function sourceLine(ctx: Context, dep: Requirement, specifier: string, marker: string, source: Source): string {
  const extras = extrasText(dep.extras);
  const where = ctx.tool === "uv" ? "[tool.uv.sources]" : "[tool.poetry.dependencies]";
  switch (source.kind) {
    case "path": {
      const path = releasePath(source.path);
      if (path === null || !hasPath(ctx.files, path)) {
        refuse(`${where} installs "${dep.name}" from the path "${source.declared}", which isn't in the deploy (paths are relative to pyproject.toml and must be inside the uploaded folder). Include that folder in the deploy.`);
      }
      return `./${path}${extras}${markerText(marker)}`;
    }
    case "workspace": {
      const member = workspaceMembers(ctx.files, ctx.data).find((m) => normalize(m.name) === normalize(dep.name));
      if (!member) {
        refuse(`${where} marks "${dep.name}" as a workspace member, but no folder in [tool.uv.workspace].members of the deploy has a pyproject.toml naming that project. Include the member's folder in the deploy.`);
      }
      return `./${member.path}${extras}${markerText(marker)}`;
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

function plainLine(dep: Requirement, specifier: string, marker: string): string {
  return `${dep.name}${extrasText(dep.extras)}${specifier}${markerText(marker)}`;
}

interface Collected {
  /** Lines by normalised name, in order. */
  readonly lines: Map<string, string>;
  /** The `[project].dependencies` requirements by normalised name (a Poetry entry of the same name adds a source to one). */
  readonly requirements: Map<string, Requirement>;
}

/** `[project].dependencies`: each requirement as written, unless a source pins it. */
function projectDependencies(ctx: Context, out: Collected): void {
  const deps = table(ctx.data, "project")["dependencies"];
  for (const raw of Array.isArray(deps) ? deps : []) {
    if (typeof raw !== "string") continue;
    if (hasControlCharacter(raw)) refuse(`[project].dependencies has an entry with a line break or control character in it.`);
    const dep = parseRequirement(raw);
    if (!dep || dep.extras.some((e) => !EXTRA_NAME.test(e))) refuse(`[project].dependencies has an entry that isn't a package requirement: "${raw.trim().slice(0, 80)}".`);
    const source = dep.direct ? null : uvSource(ctx, dep.name);
    const specifier = dep.specifier;
    const line = dep.direct ? raw.trim() : source ? sourceLine(ctx, dep, specifier, dep.marker, source) : plainLine(dep, specifier, dep.marker);
    out.lines.set(normalize(dep.name), line);
    out.requirements.set(normalize(dep.name), dep);
  }
}

/** One Poetry dependency's entry (a constraint string, a table, or a list of them) for the image: the entry that applies, or null with a note. */
function chosenEntry(name: string, entry: unknown, notes: string[]): Table | string | null {
  for (const candidate of Array.isArray(entry) ? entry : [entry]) {
    if (isTable(candidate)) {
      if (typeof candidate["python"] === "string" && !pythonSelectorMatches(candidate["python"])) {
        notes.push(`skipping "${name}": python = "${candidate["python"]}" doesn't match Python ${IMAGE_PYTHON.join(".")}`);
        continue;
      }
      if (typeof candidate["platform"] === "string" && !platformMatches(candidate["platform"])) {
        notes.push(`skipping "${name}": platform = "${candidate["platform"]}" doesn't match ${IMAGE_PLATFORM}`);
        continue;
      }
      return candidate;
    }
    if (typeof candidate === "string") return candidate;
  }
  if (Array.isArray(entry) || isTable(entry)) return null;
  notes.push(`skipping "${name}": no constraint of it is usable`);
  return null;
}

/** pip specifiers for a Poetry constraint; with alternatives (`^2.3 || ^3.0`) the last one, since pip can't OR specifiers. */
function poetrySpecifier(name: string, constraint: string, notes: string[]): string {
  const alternatives = alternativesOf(constraint);
  if (alternatives.length === 0) return "";
  const last = alternatives[alternatives.length - 1] as string;
  if (alternatives.length > 1) notes.push(`${name}: "${constraint.trim()}" has several alternatives; installing the last one (${last})`);
  return poetrySpecifiers(last).join(",");
}

const splitExtras = (value: unknown): string[] =>
  (Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\s,]+/) : [])
    .filter((e): e is string => typeof e === "string")
    .map((e) => e.trim())
    .filter((e) => e !== "");

/** Poetry's `[tool.poetry.dependencies]`. */
function poetryDependencies(ctx: Context, out: Collected): void {
  const poetry = table(ctx.data, "tool", "poetry", "dependencies");
  for (const [name, raw] of Object.entries(poetry)) {
    if (name.toLowerCase() === "python") continue;
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(name)) refuse(`[tool.poetry.dependencies] has an entry whose name isn't a package name: "${name.slice(0, 80)}".`);
    const entry = chosenEntry(name, raw, ctx.notes);
    if (entry === null) continue;
    const spec = typeof entry === "string" ? { version: entry } : entry;
    if (spec["optional"] === true) {
      ctx.notes.push(`skipping "${name}": an optional dependency (installed only through an extra)`);
      continue;
    }
    const extras = splitExtras(spec["extras"]);
    if (extras.some((e) => !EXTRA_NAME.test(e))) refuse(`[tool.poetry.dependencies] gives "${name}" an extra with unusual characters.`);
    const marker = typeof spec["markers"] === "string" ? spec["markers"].trim() : "";
    if (hasControlCharacter(marker) || hasControlCharacter(String(spec["version"] ?? ""))) refuse(`[tool.poetry.dependencies] has an entry for "${name}" with a line break or control character in it.`);
    const version = typeof spec["version"] === "string" ? spec["version"] : "*";
    const key = normalize(name);
    const base = out.requirements.get(key);
    const source = poetrySource(name, spec);
    // Poetry 2: a name listed in [project].dependencies and here is one dependency; this entry only adds where it comes
    // from (and its version, when it has one).
    if (base && source === null) continue;
    const mergedExtras = [...new Set([...(base?.extras ?? []), ...extras])];
    const mergedMarker = marker || base?.marker || "";
    const dep: Requirement = { name, extras: mergedExtras, specifier: "", marker: mergedMarker, direct: false };
    const specifier = base && typeof spec["version"] !== "string" ? base.specifier : poetrySpecifier(name, version, ctx.notes);
    out.lines.set(key, source ? sourceLine(ctx, dep, specifier, mergedMarker, source) : plainLine(dep, specifier, mergedMarker));
  }
}

/**
 * The requirements file text for a release (see the top of this file), or null when there is none to write: the release has
 * a `requirements.txt` (the builder installs that), no `pyproject.toml`, an unreadable one, or no dependencies in it.
 * Throws a 422 `DomainError` when a dependency is pinned somewhere the builder can't install it from.
 */
export function pythonRequirements(files: DeployFiles): string | null {
  if ("requirements.txt" in files || !(("pyproject.toml") in files)) return null;
  const text = fileText(files["pyproject.toml"] as Uint8Array);
  let data: Table;
  try {
    data = text === null ? {} : (parseToml(text) as Table);
  } catch (err) {
    console.warn(`[python-requirements] pyproject.toml isn't valid TOML, installing no dependencies from it: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  const lines = new Map<string, string>();
  const options: string[] = [];
  const notes: string[] = [];
  const uv: Context = { files, data, options, notes, tool: "uv" };
  const poetry: Context = { ...uv, tool: "Poetry" };
  const collected: Collected = { lines, requirements: new Map() };
  const defaultIndex = defaultIndexOption(uv);
  if (defaultIndex !== null && !options.includes(defaultIndex)) options.push(defaultIndex);
  projectDependencies(uv, collected);
  poetryDependencies(poetry, collected);
  if (lines.size === 0) return null;
  const header = ["# Generated by Easier from pyproject.toml (no requirements.txt in the deploy). Installed with `pip install -r`."];
  return [...header, ...options, ...new Set(lines.values()), ...notes.map((n) => `# easier: ${n}`)].join("\n") + "\n";
}

/**
 * The files of the build's source archive for a server release: the release's files with `.easier-requirements.txt`
 * added when `pythonRequirements` has something to say (and any file of that name the upload brought dropped: the one
 * the builder reads is always ours, never the upload's). These files go only into the archive the builder reads; the
 * release's own files are untouched. An app's `.dockerignore` gets a line that keeps the generated file in the build context.
 */
export function withGeneratedRequirements(files: DeployFiles): DeployFiles {
  const { [GENERATED_REQUIREMENTS_FILE]: _uploaded, ...rest } = files;
  const text = pythonRequirements(rest);
  if (text === null) return rest;
  // The build context honours the app's own .dockerignore, which may well exclude dotfiles (`.*`): keep ours.
  const ignore = rest[".dockerignore"];
  const withIgnore: DeployFiles = ignore
    ? { ...rest, ".dockerignore": new TextEncoder().encode(`${new TextDecoder().decode(ignore)}\n!${GENERATED_REQUIREMENTS_FILE}\n`) }
    : rest;
  return { ...withIgnore, [GENERATED_REQUIREMENTS_FILE]: new TextEncoder().encode(text) };
}
