import { describe, expect, test } from "bun:test";
import { DomainError } from "../errors.ts";
import type { DeployFiles } from "../files.ts";
import {
  GENERATED_REQUIREMENTS_FILE,
  poetrySpecifiers,
  pythonRequirements,
  pythonSelectorMatches,
  withGeneratedRequirements,
} from "./python-requirements.ts";

/** user:password@ for credential-refusal tests, built at run time so the source holds nothing a secret scanner reads as one. */
const auth = (user: string, password: string): string => [user, password].join(":") + "@";

const enc = new TextEncoder();
const files = (input: Record<string, string>): DeployFiles =>
  Object.fromEntries(Object.entries(input).map(([path, text]) => [path, enc.encode(text)]));

/** The requirement lines (no comments, no options) the release's pyproject.toml gives. */
const requirements = (pyproject: string, extra: Record<string, string> = {}): string[] =>
  lines(pythonRequirements(files({ "pyproject.toml": pyproject, "main.py": "import flask\n", ...extra })));
const lines = (text: string | null): string[] => (text ?? "").split("\n").filter((l) => l !== "" && !l.startsWith("#") && !l.startsWith("--"));
const options = (pyproject: string, extra: Record<string, string> = {}): string[] =>
  (pythonRequirements(files({ "pyproject.toml": pyproject, ...extra })) ?? "").split("\n").filter((l) => l.startsWith("--"));
const poetry = (deps: string): string[] => requirements(`[tool.poetry.dependencies]\npython = "^3.9"\n${deps}`);

/** The refusal a release gets (a 422 DomainError), or null. */
function refusal(pyproject: string, extra: Record<string, string> = {}): DomainError | null {
  try {
    pythonRequirements(files({ "pyproject.toml": pyproject, "main.py": "import flask\n", ...extra }));
    return null;
  } catch (err) {
    if (err instanceof DomainError) return err;
    throw err;
  }
}

describe("Poetry constraints as pip specifiers", () => {
  test("caret, tilde, compatible release, wildcard, exact and comparison forms", () => {
    expect(poetrySpecifiers("^1.2.3")).toEqual([">=1.2.3", "<2"]);
    expect(poetrySpecifiers("^0.2.3")).toEqual([">=0.2.3", "<0.3"]);
    expect(poetrySpecifiers("^0.0.3")).toEqual([">=0.0.3", "<0.0.4"]);
    expect(poetrySpecifiers("^0")).toEqual([">=0", "<1"]);
    expect(poetrySpecifiers("~1.2.3")).toEqual([">=1.2.3", "<1.3"]);
    expect(poetrySpecifiers("~1.2")).toEqual([">=1.2", "<1.3"]);
    expect(poetrySpecifiers("~1")).toEqual([">=1", "<2"]);
    expect(poetrySpecifiers("~=2.32.0")).toEqual([">=2.32.0", "<2.33"]);
    expect(poetrySpecifiers("~=2.3")).toEqual([">=2.3", "<3"]);
    expect(poetrySpecifiers("1.2.*")).toEqual(["==1.2.*"]);
    expect(poetrySpecifiers("1.2.3")).toEqual(["==1.2.3"]);
    expect(poetrySpecifiers("==1.2.3")).toEqual(["==1.2.3"]);
    expect(poetrySpecifiers("*")).toEqual([]);
    expect(poetrySpecifiers(">=1.2,<2.0")).toEqual([">=1.2", "<2.0"]);
    expect(poetrySpecifiers(">=1.2 <2.0")).toEqual([">=1.2", "<2.0"]);
    expect(poetrySpecifiers(">= 1.2, != 1.5")).toEqual([">=1.2", "!=1.5"]);
  });

  test("pre-release bounds keep their upper bound", () => {
    expect(poetrySpecifiers("^1.2.3rc1")).toEqual([">=1.2.3rc1", "<2"]);
    expect(poetrySpecifiers("~1.2.3b2")).toEqual([">=1.2.3b2", "<1.3"]);
    expect(poetrySpecifiers("^2.0.0a1")).toEqual([">=2.0.0a1", "<3"]);
    expect(poetrySpecifiers("^0.4.0.dev1")).toEqual([">=0.4.0.dev1", "<0.5"]);
    expect(poetrySpecifiers(">=1.0rc1")).toEqual([">=1.0rc1"]);
  });

  test("a python selector is evaluated against the image's Python 3.12", () => {
    expect(pythonSelectorMatches("^3.9")).toBe(true);
    expect(pythonSelectorMatches(">=3.8,<3.12")).toBe(false);
    expect(pythonSelectorMatches(">=3.8 <3.13")).toBe(true);
    expect(pythonSelectorMatches("~3.10 || ^3.12")).toBe(true);
    expect(pythonSelectorMatches("~3.10")).toBe(false);
    expect(pythonSelectorMatches("<3.9")).toBe(false);
    expect(pythonSelectorMatches("==3.12.*")).toBe(true);
    expect(pythonSelectorMatches("!=3.12")).toBe(true); // Poetry: python_full_version != "3.12.0"
    expect(pythonSelectorMatches("!=3.12.16")).toBe(false);
    expect(pythonSelectorMatches("!=3.12.*")).toBe(false); // excludes every 3.12.x
    expect(pythonSelectorMatches("!=3.11.*")).toBe(true);
    expect(pythonSelectorMatches("==3.12.*")).toBe(true);
    expect(pythonSelectorMatches("*")).toBe(true);
    expect(pythonSelectorMatches("^2.7 | ^3.5")).toBe(true);
  });
});

describe("Poetry dependencies", () => {
  test("a string constraint, a table, wildcards and `*`", () => {
    expect(
      poetry(`
requests = "^2.31"
flask = { version = "~3.0.0" }
numpy = "*"
pandas = "1.5.*"
rich = ">=13,<14"
`),
    ).toEqual(["requests>=2.31,<3", "flask>=3.0.0,<3.1", "numpy", "pandas==1.5.*", "rich>=13,<14"]);
  });

  test("`^2.3 || ^3.0` and a single `|` install the last alternative", () => {
    expect(poetry('flask = "^2.3 || ^3.0"')).toEqual(["flask>=3.0,<4"]);
    expect(poetry('flask = "^2.3 | ^3.0"')).toEqual(["flask>=3.0,<4"]);
    expect(poetry('flask = { version = "^2.3 || ^3.0", extras = ["async"] }')).toEqual(["flask[async]>=3.0,<4"]);
    // The build log (the generated file) says so.
    const text = pythonRequirements(files({ "pyproject.toml": '[tool.poetry.dependencies]\nflask = "^2.3 || ^3.0"\n' }))!;
    expect(text).toContain('# easier: "flask": "^2.3 || ^3.0" has several alternatives');
  });

  test("pre-release bounds are kept", () => {
    expect(poetry('flask = "^1.2.3rc1"')).toEqual(["flask>=1.2.3rc1,<2"]);
  });

  test("extras as a list or as a string, and markers", () => {
    expect(poetry('requests = { version = "~2.32.0", extras = ["socks", "security"] }')).toEqual(["requests[socks,security]>=2.32.0,<2.33"]);
    expect(poetry('requests = { version = "^2", extras = "socks" }')).toEqual(["requests[socks]>=2,<3"]);
    expect(poetry("requests = { extras = [\"socks\"] }")).toEqual(["requests[socks]"]);
    expect(poetry(`uvloop = { version = "^0.19", markers = "sys_platform != 'win32'" }`)).toEqual(["uvloop>=0.19,<0.20 ; sys_platform != 'win32'"]);
  });

  test("optional = true is skipped", () => {
    expect(poetry('psycopg2 = { version = "^2.9", optional = true }\nflask = "^3"')).toEqual(["flask>=3,<4"]);
  });

  test("python and platform keys are evaluated for the image (Python 3.12 on Linux): pywin32 with platform = win32 is dropped", () => {
    expect(
      poetry(`
pywin32 = { version = "^306", platform = "win32" }
colorama = { version = "^0.4", platform = "linux" }
uvloop = { version = "^0.19", platform = "!=win32" }
old = { version = "^1", python = ">=3.8,<3.12" }
new = { version = "^2", python = "^3.9" }
`),
    ).toEqual(["colorama>=0.4,<0.5", "uvloop>=0.19,<0.20", "new>=2,<3"]);
    const text = pythonRequirements(files({ "pyproject.toml": '[tool.poetry.dependencies]\npywin32 = { version = "^306", platform = "win32" }\nflask = "*"\n' }))!;
    expect(text).toContain('# easier: skipping "pywin32": platform = "win32" doesn\'t match linux');
    expect(text).not.toMatch(/^pywin32/m);
  });

  test("a list of constraints uses the first entry whose python selector (and platform) matches", () => {
    expect(
      poetry(`
numpy = [
  { version = "^1.21", python = "<3.10" },
  { version = "^1.26", python = ">=3.10" },
]
scipy = [
  { version = "^1.5", platform = "win32" },
  { version = "^1.11", platform = "linux" },
]
gone = [{ version = "^1", python = "<3.8" }]
`),
    ).toEqual(["numpy>=1.26,<2", "scipy>=1.11,<2"]);
  });

  test("python itself is not a dependency, and a name must be a package name", () => {
    expect(poetry('flask = "^3"')).toEqual(["flask>=3,<4"]);
    expect(refusal('[tool.poetry.dependencies]\n"flask\\n--index-url http://evil" = "1"\n')?.status).toBe(422);
  });
});

describe("[project].dependencies (PEP 621)", () => {
  test("requirements are used as written; extras and markers are kept", () => {
    expect(
      requirements(`[project]\nname = "x"\ndependencies = ["fastapi[standard]>=0.115", "uvicorn (>=0.30)", "tomli>=2 ; python_version < '3.11'"]\n`),
    ).toEqual(["fastapi[standard]>=0.115", "uvicorn>=0.30", "tomli>=2 ; python_version < '3.11'"]);
  });

  test("[project] and Poetry dependencies are both installed; a name in both is one dependency", () => {
    expect(
      requirements(`[project]\ndependencies = ["flask>=3"]\n[tool.poetry.dependencies]\npython = "^3.9"\nflask = "^3"\nrequests = "^2"\n`),
    ).toEqual(["flask>=3", "requests>=2,<3"]);
  });

  test("nothing to install: no file", () => {
    expect(pythonRequirements(files({ "pyproject.toml": "[tool.ruff]\nline-length = 100\n" }))).toBeNull();
    expect(pythonRequirements(files({ "pyproject.toml": "[project]\ndependencies = []\n" }))).toBeNull();
    expect(pythonRequirements(files({ "pyproject.toml": "this is [not toml" }))).toBeNull();
    // Everything skipped.
    expect(pythonRequirements(files({ "pyproject.toml": '[tool.poetry.dependencies]\npywin32 = { version = "1", platform = "win32" }\n' }))).toBeNull();
  });

  test("a requirements.txt (or no pyproject.toml) means no generated file", () => {
    expect(pythonRequirements(files({ "requirements.txt": "flask\n", "pyproject.toml": '[project]\ndependencies = ["flask"]\n' }))).toBeNull();
    expect(pythonRequirements(files({ "main.py": "import flask\n" }))).toBeNull();
  });

  test("an entry that isn't a requirement is refused, and a line break can't smuggle in an option", () => {
    expect(refusal('[project]\ndependencies = ["flask\\n--index-url http://evil.example/"]\n')?.code).toBe("unsupported_python_dependency");
    expect(refusal('[project]\ndependencies = ["--index-url http://evil.example/"]\n')?.status).toBe(422);
    expect(refusal('[tool.poetry.dependencies]\nflask = { version = "1", markers = "a\\n--index-url http://x" }\n')?.status).toBe(422);
  });
});

describe("local sources: path and workspace", () => {
  const uv = (dependencies: string, sources: string) => `[project]\nname = "app"\ndependencies = [${dependencies}]\n[tool.uv.sources]\n${sources}\n`;

  test("a uv path source that is in the release installs from the path, never from PyPI by name", () => {
    const pyproject = uv('"helpers>=0.1", "flask"', 'helpers = { path = "libs/helpers" }');
    const tree = { "libs/helpers/pyproject.toml": '[project]\nname = "helpers"\n', "libs/helpers/helpers.py": "x = 1\n" };
    expect(requirements(pyproject, tree)).toEqual(["./libs/helpers", "flask"]);
    // `./` and a path through `..` that stays inside the release.
    expect(requirements(uv('"helpers"', 'helpers = { path = "./libs/../libs/helpers/" }'), tree)).toEqual(["./libs/helpers"]);
  });

  test("extras and markers of the requirement stay with the path", () => {
    const tree = { "libs/helpers/pyproject.toml": "[project]\n" };
    expect(requirements(uv("\"helpers[extra]>=1 ; sys_platform == 'linux'\"", 'helpers = { path = "libs/helpers" }'), tree)).toEqual([
      "./libs/helpers[extra] ; sys_platform == 'linux'",
    ]);
  });

  test("a path that is a wheel or sdist file works too", () => {
    expect(requirements(uv('"x"', 'x = { path = "vendor/x-1.0-py3-none-any.whl" }'), { "vendor/x-1.0-py3-none-any.whl": "zip" })).toEqual([
      "./vendor/x-1.0-py3-none-any.whl",
    ]);
  });

  test("a path missing from the upload refuses the deploy with a message that says what to do", () => {
    const err = refusal(uv('"helpers"', 'helpers = { path = "libs/helpers" }'));
    expect(err?.status).toBe(422);
    expect(err?.code).toBe("unsupported_python_dependency");
    expect(err?.message).toContain('"helpers"');
    // The reason and the dependency's name; never the entry's own text.
    expect(err?.message).toContain("isn't in the deploy");
    expect(err?.message).toContain("Include that folder in the deploy");
    expect(err?.message).toContain("requirements.txt");
    expect(err?.message).toContain("Dockerfile");
    // Outside the upload (`..`) and absolute paths can't be in it.
    expect(refusal(uv('"helpers"', 'helpers = { path = "../helpers" }'))?.status).toBe(422);
    expect(refusal(uv('"helpers"', 'helpers = { path = "/opt/helpers" }'))?.status).toBe(422);
    expect(refusal(uv('"helpers"', 'helpers = { path = "." }'))?.status).toBe(422);
  });

  test("a uv workspace member installs from the member's folder; one that isn't in the release refuses", () => {
    const root = `[project]\nname = "app"\ndependencies = ["core", "flask"]\n[tool.uv.sources]\ncore = { workspace = true }\n[tool.uv.workspace]\nmembers = ["packages/*"]\nexclude = ["packages/old"]\n`;
    const tree = {
      "packages/core/pyproject.toml": '[project]\nname = "Core"\n',
      "packages/other/pyproject.toml": '[project]\nname = "other"\n',
      "packages/old/pyproject.toml": '[project]\nname = "core"\n',
    };
    expect(requirements(root, tree)).toEqual(["./packages/core", "flask"]);
    const err = refusal(root, { "packages/other/pyproject.toml": '[project]\nname = "other"\n' });
    expect(err?.status).toBe(422);
    expect(err?.message).toContain('"core"');
    expect(err?.message).toContain("workspace member");
  });

  test("Poetry path and develop dependencies install from the folder; a missing one refuses", () => {
    const tree = { "libs/helpers/pyproject.toml": "[project]\n" };
    expect(poetryWith('helpers = { path = "libs/helpers", develop = true, extras = ["x"] }', tree)).toEqual(["./libs/helpers[x]"]);
    expect(poetryWith('flask = "^3"\nhelpers = { path = "libs/helpers" }', tree)).toEqual(["flask>=3,<4", "./libs/helpers"]);
    expect(refusal('[tool.poetry.dependencies]\nhelpers = { path = "libs/helpers" }\n')?.message).toContain("isn't in the deploy");
  });

  const poetryWith = (deps: string, extra: Record<string, string>) => requirements(`[tool.poetry.dependencies]\npython = "^3.9"\n${deps}\n`, extra);
});

describe("git and url sources", () => {
  const uv = (sources: string, dependencies = '"mylib>=1"') => `[project]\ndependencies = [${dependencies}]\n[tool.uv.sources]\n${sources}\n`;

  test("a uv git source installs from the URL at its revision, never by name", () => {
    expect(requirements(uv('mylib = { git = "https://github.com/org/mylib", tag = "v1.2.3" }'))).toEqual(["mylib @ git+https://github.com/org/mylib@v1.2.3"]);
    expect(requirements(uv('mylib = { git = "https://github.com/org/mylib.git", rev = "abc1234" }'))).toEqual(["mylib @ git+https://github.com/org/mylib.git@abc1234"]);
    expect(requirements(uv('mylib = { git = "https://github.com/org/mylib", branch = "main", subdirectory = "py" }'))).toEqual([
      "mylib @ git+https://github.com/org/mylib@main#subdirectory=py",
    ]);
    expect(requirements(uv('mylib = { git = "https://github.com/org/mylib" }'))).toEqual(["mylib @ git+https://github.com/org/mylib"]);
    expect(requirements(uv('mylib = { git = "git+https://github.com/org/mylib", rev = "r1" }', '"mylib[extra]"'))).toEqual(["mylib[extra] @ git+https://github.com/org/mylib@r1"]);
  });

  test("a uv url source installs from the URL", () => {
    expect(requirements(uv('mylib = { url = "https://example.com/dl/mylib-1.0-py3-none-any.whl" }'))).toEqual([
      "mylib @ https://example.com/dl/mylib-1.0-py3-none-any.whl",
    ]);
  });

  test("Poetry git and url dependencies", () => {
    expect(poetry('mylib = { git = "https://github.com/org/mylib.git", rev = "deadbeef", extras = ["x"] }')).toEqual([
      "mylib[x] @ git+https://github.com/org/mylib.git@deadbeef",
    ]);
    expect(poetry('mylib = { url = "https://example.com/mylib-1.0.tar.gz" }')).toEqual(["mylib @ https://example.com/mylib-1.0.tar.gz"]);
  });

  test("a URL the builder can't use refuses the deploy: ssh, plain http, credentials (never echoed), an environment variable", () => {
    for (const source of [
      'mylib = { git = "git@github.com:org/mylib.git" }',
      'mylib = { git = "ssh://git@github.com/org/mylib.git" }',
      'mylib = { git = "http://github.com/org/mylib" }',
      'mylib = { url = "http://example.com/mylib.whl" }',
      'mylib = { url = "https://${TOKEN}@example.com/mylib.whl" }',
    ]) {
      const err = refusal(uv(source));
      expect(err?.status).toBe(422);
      expect(err?.message).toContain('"mylib"');
      expect(err?.message).toContain("requirements.txt");
    }
    const withToken = refusal(uv(`mylib = { git = "https://${auth("ghp_SECRET123", "x-oauth-basic")}github.com/org/mylib" }`));
    expect(withToken?.status).toBe(422);
    expect(withToken?.message).not.toContain("SECRET123");
    const withUser = refusal(uv('mylib = { url = "https://ghp_SECRET456@example.com/mylib.whl" }'));
    expect(withUser?.message).not.toContain("SECRET456");
  });

  test("a hostile revision is refused", () => {
    expect(refusal(uv('mylib = { git = "https://github.com/org/mylib", rev = "x\\n--index-url http://evil" }'))?.status).toBe(422);
  });
});

describe("package indexes", () => {
  const torch = (index: string, sources = 'torch = { index = "pytorch" }', dependencies = '"torch>=2.0"') =>
    `[project]\ndependencies = [${dependencies}, "flask"]\n[tool.uv.sources]\n${sources}\n${index}\n`;
  const CPU = '[[tool.uv.index]]\nname = "pytorch"\nurl = "https://download.pytorch.org/whl/cpu"\nexplicit = true\n';

  test("a uv index pin to a public URL adds --extra-index-url and installs the package by name", () => {
    const text = pythonRequirements(files({ "pyproject.toml": torch(CPU), "main.py": "1" }))!;
    expect(text.split("\n").filter((l) => l !== "" && !l.startsWith("#"))).toEqual(["--extra-index-url https://download.pytorch.org/whl/cpu", "torch>=2.0", "flask"]);
  });

  test("the index option is added once, however many packages use the index", () => {
    const pyproject = `[project]\ndependencies = ["torch>=2", "torchvision"]\n[tool.uv.sources]\ntorch = { index = "pytorch" }\ntorchvision = { index = "pytorch" }\n${CPU}`;
    expect(options(pyproject)).toEqual(["--extra-index-url https://download.pytorch.org/whl/cpu"]);
  });

  test("an index pinned to PyPI needs no option; an unused index declaration adds none", () => {
    const pypi = '[[tool.uv.index]]\nname = "pypi"\nurl = "https://pypi.org/simple"\n';
    expect(options(torch(pypi, 'torch = { index = "pypi" }'))).toEqual([]);
    expect(requirements(torch(pypi, 'torch = { index = "pypi" }'))).toEqual(["torch>=2.0", "flask"]);
    expect(options(`[project]\ndependencies = ["flask"]\n${CPU}`)).toEqual([]);
  });

  test("a uv index with default = true replaces PyPI for everything: --index-url", () => {
    const mirror = '[[tool.uv.index]]\nname = "mirror"\nurl = "https://mirror.example.com/simple"\ndefault = true\n';
    expect(options(`[project]\ndependencies = ["flask"]\n${mirror}`)).toEqual(["--index-url https://mirror.example.com/simple"]);
    expect(options(torch(`${mirror}${CPU}`))).toEqual(["--index-url https://mirror.example.com/simple", "--extra-index-url https://download.pytorch.org/whl/cpu"]);
  });

  test("Poetry's source = \"name\" uses [[tool.poetry.source]] the same way", () => {
    const pyproject = `[tool.poetry.dependencies]\npython = "^3.9"\ntorch = { version = "^2.1", source = "pytorch" }\nflask = "^3"\n\n[[tool.poetry.source]]\nname = "pytorch"\nurl = "https://download.pytorch.org/whl/cpu"\npriority = "explicit"\n`;
    expect(options(pyproject)).toEqual(["--extra-index-url https://download.pytorch.org/whl/cpu"]);
    expect(requirements(pyproject)).toEqual(["torch>=2.1,<3", "flask>=3,<4"]);
    expect(requirements(pyproject.replace('name = "pytorch"\nurl', 'name = "PyPI"\nurl').replace('source = "pytorch"', 'source = "pypi"'))).toEqual(["torch>=2.1,<3", "flask>=3,<4"]);
  });

  test("Poetry 2: a [tool.poetry.dependencies] entry gives a [project] dependency its source", () => {
    const pyproject = `[project]\ndependencies = ["torch (>=2.1)"]\n[tool.poetry.dependencies]\ntorch = { source = "pytorch" }\n[[tool.poetry.source]]\nname = "pytorch"\nurl = "https://download.pytorch.org/whl/cpu"\npriority = "explicit"\n`;
    expect(options(pyproject)).toEqual(["--extra-index-url https://download.pytorch.org/whl/cpu"]);
    expect(requirements(pyproject)).toEqual(["torch>=2.1"]);
  });

  test("an index that isn't declared, has no usable URL, or needs credentials refuses the deploy (and never echoes the credentials)", () => {
    const undeclared = refusal('[project]\ndependencies = ["torch"]\n[tool.uv.sources]\ntorch = { index = "pytorch" }\n');
    expect(undeclared?.status).toBe(422);
    expect(undeclared?.message).toContain('"pytorch"');
    expect(undeclared?.message).toContain("[[tool.uv.index]]");
    expect(undeclared?.message).toContain("requirements.txt");
    expect(undeclared?.message).toContain("Dockerfile");
    for (const index of [
      '[[tool.uv.index]]\nname = "pytorch"\n',
      '[[tool.uv.index]]\nname = "pytorch"\nurl = "./local-index"\n',
      '[[tool.uv.index]]\nname = "pytorch"\nurl = "http://example.com/simple"\n',
      `[[tool.uv.index]]\nname = "pytorch"\nurl = "https://${auth("user", "SECRET789")}example.com/simple"\n`,
      '[[tool.uv.index]]\nname = "pytorch"\nurl = "https://${INDEX_USER}:${INDEX_PASSWORD}@example.com/simple"\n',
      '[[tool.uv.index]]\nname = "pytorch"\nurl = "https://example.com/simple"\nauthenticate = "always"\n',
    ]) {
      const err = refusal(torch(index));
      expect(err?.status).toBe(422);
      expect(err?.message).toContain("pytorch");
      expect(err?.message).not.toContain("SECRET789");
      expect(err?.message).toContain("requirements.txt");
    }
    // A default index that needs credentials is refused too, even with nothing pinned to it.
    expect(refusal(`[project]\ndependencies = ["flask"]\n[[tool.uv.index]]\nname = "corp"\nurl = "https://${auth("u", "p")}corp.example/simple"\ndefault = true\n`)?.status).toBe(422);
    // Poetry: unknown source name, credentials in the URL.
    expect(refusal('[tool.poetry.dependencies]\ntorch = { version = "1", source = "nope" }\n')?.message).toContain("[[tool.poetry.source]]");
    expect(refusal(`[tool.poetry.dependencies]\ntorch = { version = "1", source = "x" }\n[[tool.poetry.source]]\nname = "x"\nurl = "https://${auth("u", "p")}example.com/simple"\n`)?.status).toBe(422);
  });
});

describe("the generated file in the build's archive", () => {
  const PYPROJECT = '[project]\ndependencies = ["flask>=3"]\n';

  test("it is added, with the requirement lines, and the release's own files are untouched", () => {
    const release = files({ "pyproject.toml": PYPROJECT, "main.py": "import flask\n" });
    const archive = withGeneratedRequirements(release);
    expect(Object.keys(archive).sort()).toEqual([GENERATED_REQUIREMENTS_FILE, "main.py", "pyproject.toml"]);
    expect(new TextDecoder().decode(archive[GENERATED_REQUIREMENTS_FILE])).toContain("flask>=3");
    expect(Object.keys(release)).not.toContain(GENERATED_REQUIREMENTS_FILE);
    expect(GENERATED_REQUIREMENTS_FILE).toBe(".easier-requirements.txt");
  });

  test("one the upload brought is dropped: the builder only ever reads ours", () => {
    const withOwn = files({ "pyproject.toml": PYPROJECT, ".easier-requirements.txt": "evil-package\n" });
    expect(new TextDecoder().decode(withGeneratedRequirements(withOwn)[GENERATED_REQUIREMENTS_FILE])).not.toContain("evil-package");
    // With a requirements.txt (or nothing to generate) there is no such file at all, theirs included.
    expect(GENERATED_REQUIREMENTS_FILE in withGeneratedRequirements(files({ "requirements.txt": "flask\n", ".easier-requirements.txt": "x\n" }))).toBe(false);
    expect(GENERATED_REQUIREMENTS_FILE in withGeneratedRequirements(files({ "pyproject.toml": "[tool.ruff]\n", ".easier-requirements.txt": "x\n" }))).toBe(false);
  });

  test("an app's .dockerignore can't drop it", () => {
    const archive = withGeneratedRequirements(files({ "pyproject.toml": PYPROJECT, ".dockerignore": ".*\n*.md" }));
    const ignore = new TextDecoder().decode(archive[".dockerignore"]);
    expect(ignore.trimEnd().split("\n").pop()).toBe("!.easier-requirements.txt");
    expect(ignore).toContain(".*");
  });

  test("a refusal is thrown from here too", () => {
    expect(() => withGeneratedRequirements(files({ "pyproject.toml": '[project]\ndependencies = ["x"]\n[tool.uv.sources]\nx = { path = "nope" }\n' }))).toThrow(DomainError);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Council round 5

/** Every line of the generated file must be one the generator means to write. */
function expectOnlyKnownLines(text: string | null): void {
  for (const line of (text ?? "").split("\n")) {
    if (line === "") continue;
    const known =
      line.startsWith("# Generated by Easier from pyproject.toml") ||
      /^# easier: [\x20-\x7e]*$/.test(line) ||
      /^--(extra-)?index-url https:\/\/[A-Za-z0-9._~:/%+=,@-]+$/.test(line) ||
      (!/\s-/.test(line) && /^(\.\/[\w./+@%=,~-]+|[A-Za-z0-9][\w.-]*)(\[[\w.,-]+\])?(@? ?[~=!<>]=?=?[\w.*+!-]+(,[~=!<>]=?=?[\w.*+!-]+)*)?( @ (git\+)?https:\/\/[\w.~:/%+=,@-]+(#[\w=&./-]+)?)?( ; [\w '"().<>=!~,*+:/^-]+)?$/.test(line));
    expect([line, known]).toEqual([line, true]);
  }
}

describe("option injection: nothing in a pyproject.toml can add an option or a line", () => {
  const evil = "--extra-index-url https://evil.example/simple";

  test("a line break in python, platform, markers, version, extras or a path is refused (Sol's payloads)", () => {
    for (const entry of [
      `{ version = "1", platform = "win32\\n${evil}" }`,
      `{ version = "1", python = ">=3.9\\n${evil}" }`,
      `{ version = "1", markers = "sys_platform == 'linux'\\n${evil}" }`,
      `{ version = "1\\n${evil}" }`,
      `{ version = "1", extras = ["a\\n${evil}"] }`,
      `{ path = "libs/x\\n${evil}" }`,
      `{ git = "https://github.com/o/r.git\\n${evil}" }`,
    ]) {
      const err = refusal(`[tool.poetry.dependencies]\nsix = ${entry}\n`, { "libs/x/pyproject.toml": "" });
      expect([entry, err?.status, err?.code]).toEqual([entry, 422, "unsupported_python_dependency"]);
      expect(err?.message).not.toContain("evil");
    }
    // The same for the other line separators Python's splitlines knows.
    for (const separator of ["\\u2028", "\\u2029", "\\u0085", "\\u000b", "\\u000c", "\\u001c", "\\r"]) {
      expect(refusal(`[tool.poetry.dependencies]\nsix = { version = "1", platform = "win32${separator}${evil}" }\n`)?.status).toBe(422);
    }
  });

  test("an option in the tail of a PEP 621 requirement is refused (Sonnet's payload)", () => {
    for (const entry of [
      `foo>=1 ${evil}`,
      `foo ${evil}`,
      `foo>=1 --index-url https://evil.example/simple`,
      `foo>=1 ; python_version >= '3' ${evil}`,
      `foo @ https://example.com/foo.whl --hash=sha256:abc`,
      `foo>=1 -e .`,
      `foo>=1 -r other.txt`,
      `foo==1.0 --global-option=--build-option`,
      `-r requirements-dev.txt`,
      `-e git+https://github.com/o/r.git#egg=foo`,
      `--index-url https://evil.example/simple`,
      `foo\n${evil}`,
      `foo>=1 ${evil}`,
      `foo>=1 \\`,
    ]) {
      const err = refusal(`[project]\ndependencies = [${JSON.stringify(entry)}]\n`);
      expect([entry, err?.status, err?.code]).toEqual([entry, 422, "unsupported_python_dependency"]);
      // The 422 names the dependency and the reason, never the entry's text.
      expect(err?.message).not.toContain("evil");
      expect(err?.message).not.toContain("--hash");
      expect(err?.message).not.toContain("sha256");
    }
  });

  test("a marker can't carry an option either, and a Poetry marker is checked the same way", () => {
    expect(refusal(`[project]\ndependencies = ["foo; python_version > '3' and --index-url https://x.example/"]\n`)?.status).toBe(422);
    expect(refusal(`[tool.poetry.dependencies]\nfoo = { version = "1", markers = "python_version > '3' ${evil}" }\n`)?.status).toBe(422);
    // A hyphen inside a word, a quoted version or a platform name is fine.
    expect(requirements(`[project]\ndependencies = ["foo>=1; platform_machine != 'x86-64' and python_version >= '3.8'"]\n`)).toEqual([
      "foo>=1 ; platform_machine != 'x86-64' and python_version >= '3.8'",
    ]);
  });

  test("a notes line is one printable ASCII line, however odd the selector", () => {
    const text = pythonRequirements(
      files({ "pyproject.toml": `[tool.poetry.dependencies]\nflask = "^3"\npywin32 = { version = "1", python = ">=3.13 \\"é\\" \\\\" }\nfoo = { version = "1", platform = "win32 é\\"" }\n` }),
    )!;
    expectOnlyKnownLines(text);
    const notes = text.split("\n").filter((l) => l.startsWith("# easier:"));
    expect(notes.length).toBe(2);
    expect(notes.join("\n")).toContain("\\u00e9");
  });

  test("everything a realistic project produces is a known kind of line", () => {
    const text = pythonRequirements(
      files({
        "libs/mylib/pyproject.toml": '[project]\nname = "mylib"\n',
        "pyproject.toml": `[project]
name = "app"
dependencies = ["fastapi[standard]>=0.115", "mylib", "six; python_version < '3'", "six>=1.16 ; python_version >= '3'", "tomli>=2 ; python_version < '3.11'",
  "dep @ git+https://github.com/o/r.git@v1#egg=dep", "arc @ https://example.com/a/arc-1.0.tar.gz"]
[tool.uv.sources]
mylib = { path = "libs/mylib" }
[[tool.uv.index]]
name = "extra"
url = "https://download.pytorch.org/whl/cpu"
[tool.poetry.dependencies]
python = "^3.9"
requests = { version = "~2.32.0", extras = ["socks"] }
pywin32 = { version = "1", platform = "win32" }
`,
      }),
    );
    expectOnlyKnownLines(text);
    expect(text).toContain("six ; python_version < '3'");
  });
});

describe("direct references follow the URL policy of sources", () => {
  const dep = (entry: string, extra: Record<string, string> = {}) => requirements(`[project]\ndependencies = [${JSON.stringify(entry)}]\n`, extra);
  const refused = (entry: string, extra: Record<string, string> = {}) => refusal(`[project]\ndependencies = [${JSON.stringify(entry)}]\n`, extra);

  test("https and git+https are kept; a revision stays before the fragment", () => {
    expect(dep("foo @ https://example.com/dl/foo-1.0.tar.gz")).toEqual(["foo @ https://example.com/dl/foo-1.0.tar.gz"]);
    expect(dep("foo @ git+https://github.com/o/b.git@v1#egg=foo")).toEqual(["foo @ git+https://github.com/o/b.git@v1#egg=foo"]);
    expect(dep("foo[x] @ git+https://github.com/o/b.git@main#subdirectory=pkg/sub ; sys_platform == 'linux'")).toEqual([
      "foo[x] @ git+https://github.com/o/b.git@main#subdirectory=pkg/sub ; sys_platform == 'linux'",
    ]);
    expect(dep("foo @ git+https://github.com/o/b.git#egg=foo&subdirectory=pkg")).toEqual(["foo @ git+https://github.com/o/b.git#egg=foo&subdirectory=pkg"]);
    expect(dep(`foo @ https://example.com/foo.whl#sha256=${"a".repeat(64)}`)).toEqual([`foo @ https://example.com/foo.whl#sha256=${"a".repeat(64)}`]);
  });

  test("a revision after the fragment, an unknown fragment key and a fragment with a token are refused", () => {
    for (const url of [
      "git+https://github.com/o/b.git#egg=foo@v1",
      "git+https://github.com/o/b.git#token=abc123",
      "git+https://github.com/o/b.git#egg=foo&egg=bar",
      "git+https://github.com/o/b.git#subdirectory=../x",
      "https://example.com/foo.whl#sha256=nothex",
    ]) {
      const err = refused(`foo @ ${url}`);
      expect([url, err?.status]).toEqual([url, 422]);
      expect(err?.message).not.toContain("abc123");
    }
  });

  test("credentials in the userinfo or in a query string are refused, and the 422 doesn't echo them", () => {
    for (const url of [
      `https://${auth("user", "s3cret")}example.com/foo.whl`,
      "https://s3cret@example.com/foo.whl",
      `git+https://${auth("x-access-token", "s3cret")}github.com/o/b.git`,
      "https://example.com/foo.whl?token=s3cret",
      "git+https://github.com/o/b.git?access_token=s3cret",
      "https://example.com/foo.whl?X-Amz-Signature=s3cret",
    ]) {
      const err = refused(`foo @ ${url}`);
      expect([url, err?.status, err?.code]).toEqual([url, 422, "unsupported_python_dependency"]);
      expect(err?.message).not.toContain("s3cret");
      expect(err?.message).toContain('"foo"');
    }
  });

  test("ssh, http and other schemes are refused", () => {
    for (const url of ["git+ssh://git@github.com/o/b.git", "git+http://github.com/o/b.git", "http://example.com/foo.whl", "ftp://example.com/foo.whl", "git://github.com/o/b.git"]) {
      expect([url, refused(`foo @ ${url}`)?.status]).toEqual([url, 422]);
    }
  });

  test("file: is refused unless it names a folder of the upload, and then becomes a relative path", () => {
    const tree = { "libs/foo/pyproject.toml": "[project]\n" };
    expect(dep("foo @ file:///${PROJECT_ROOT}/libs/foo", tree)).toEqual(["./libs/foo"]);
    expect(dep("foo[x] @ file:libs/foo ; sys_platform == 'linux'", tree)).toEqual(["./libs/foo[x] ; sys_platform == 'linux'"]);
    expect(dep("foo @ file:./libs/foo", tree)).toEqual(["./libs/foo"]);
    for (const url of ["file:///etc/passwd", "file:///app/libs/foo", "file:///${PROJECT_ROOT}/../outside", "file:libs/missing", "file:../x", "file:libs/foo?x=1", "file:libs/foo#frag"]) {
      expect([url, refused(`foo @ ${url}`, tree)?.status]).toEqual([url, 422]);
    }
  });

  test("a PEP 621 direct reference isn't replaced by a uv source or a Poetry entry of the same name", () => {
    expect(
      requirements(`[project]\ndependencies = ["foo @ https://example.com/foo.whl"]\n[tool.poetry.dependencies]\nfoo = { path = "libs/foo" }\n`, { "libs/foo/pyproject.toml": "" }),
    ).toEqual(["foo @ https://example.com/foo.whl"]);
  });

  test("git and url sources refuse a query string or a fragment too", () => {
    for (const source of [
      'foo = { git = "https://github.com/o/b.git?token=s3cret" }',
      'foo = { git = "https://github.com/o/b.git#egg=foo" }',
      'foo = { url = "https://example.com/foo.whl?sig=s3cret" }',
    ]) {
      const err = refusal(`[project]\ndependencies = ["foo"]\n[tool.uv.sources]\n${source}\n`);
      expect([source, err?.status]).toEqual([source, 422]);
      expect(err?.message).not.toContain("s3cret");
    }
  });

  test("an index URL with a query string or a fragment is refused, without echoing it", () => {
    for (const url of ["https://pypi.example.com/simple?token=s3cret", "https://pypi.example.com/simple#s3cret"]) {
      const err = refusal(`[project]\ndependencies = ["foo"]\n[tool.uv.sources]\nfoo = { index = "p" }\n[[tool.uv.index]]\nname = "p"\nurl = "${url}"\n`);
      expect([url, err?.status]).toEqual([url, 422]);
      expect(err?.message).not.toContain("s3cret");
    }
  });
});

describe("duplicate PEP 621 names keep every line", () => {
  test("the six split by marker, and names that differ only in case", () => {
    expect(requirements(`[project]\ndependencies = ["six; python_version < '3'", "six>=1.16; python_version >= '3'"]\n`)).toEqual([
      "six ; python_version < '3'",
      "six>=1.16 ; python_version >= '3'",
    ]);
    expect(requirements(`[project]\ndependencies = ["Flask>=2", "flask<3"]\n`)).toEqual(["Flask>=2", "flask<3"]);
    // An exact repeat is one line.
    expect(requirements(`[project]\ndependencies = ["flask>=2", "flask>=2"]\n`)).toEqual(["flask>=2"]);
  });

  test("a Poetry entry that adds a source applies it to every line of the name; one with no source adds nothing", () => {
    const tree = { "libs/six/pyproject.toml": "[project]\n" };
    expect(
      requirements(
        `[project]\ndependencies = ["six; python_version < '3'", "six>=1.16; python_version >= '3'"]\n[tool.poetry.dependencies]\nsix = { path = "libs/six" }\n`,
        tree,
      ),
    ).toEqual(["./libs/six ; python_version < '3'", "./libs/six ; python_version >= '3'"]);
    expect(requirements(`[project]\ndependencies = ["six; python_version < '3'", "six>=1.16; python_version >= '3'"]\n[tool.poetry.dependencies]\nsix = "^1.16"\n`)).toEqual([
      "six ; python_version < '3'",
      "six>=1.16 ; python_version >= '3'",
    ]);
  });
});

describe("Python selectors are evaluated on a concrete patch of 3.12", () => {
  test("`>3.12` holds on 3.12.x; `<3.12.5` doesn't; bounds read as Poetry's python_full_version (only == is a prefix)", () => {
    expect(pythonSelectorMatches(">3.12")).toBe(true);
    expect(pythonSelectorMatches(">=3.12")).toBe(true);
    expect(pythonSelectorMatches("<3.12.5")).toBe(false);
    expect(pythonSelectorMatches("<=3.12.5")).toBe(false);
    expect(pythonSelectorMatches(">=3.12.5")).toBe(true);
    expect(pythonSelectorMatches(">3.12.99")).toBe(false);
    expect(pythonSelectorMatches("<3.13")).toBe(true);
    expect(pythonSelectorMatches("<=3.12")).toBe(false); // Poetry: python_full_version <= "3.12.0"
    expect(pythonSelectorMatches("<=3")).toBe(false);
    expect(pythonSelectorMatches("<=3.11")).toBe(false);
    expect(pythonSelectorMatches("==3.12")).toBe(true);
    expect(pythonSelectorMatches("!=3.12")).toBe(true); // Poetry: python_full_version != "3.12.0"
    expect(pythonSelectorMatches("!=3.12.16")).toBe(false);
    expect(pythonSelectorMatches("!=3.12.*")).toBe(false); // excludes every 3.12.x
    expect(pythonSelectorMatches("!=3.11.*")).toBe(true);
    expect(pythonSelectorMatches("==3.12.*")).toBe(true);
    expect(pythonSelectorMatches("==3.12.0")).toBe(false);
    expect(pythonSelectorMatches("^3.12")).toBe(true);
    expect(pythonSelectorMatches("~3.12")).toBe(true);
    expect(pythonSelectorMatches("<3.12")).toBe(false);
    expect(pythonSelectorMatches(">3.13")).toBe(false);
  });

  test("a dependency with `python = \">3.12\"` is installed, one with `<3.12.5` is skipped with a note", () => {
    const text = pythonRequirements(
      files({ "pyproject.toml": '[tool.poetry.dependencies]\na = { version = "1", python = ">3.12" }\nb = { version = "1", python = "<3.12.5" }\n' }),
    )!;
    expect(lines(text)).toEqual(["a==1"]);
    expect(text).toContain('# easier: skipping "b": python = "<3.12.5" doesn\'t match Python 3.12.');
  });
});

describe("nits", () => {
  test("`^1.2.*` is translated (pip allows a wildcard only after == and !=)", () => {
    expect(poetrySpecifiers("^1.2.*")).toEqual([">=1.2", "<2"]);
    expect(poetrySpecifiers("~1.2.*")).toEqual([">=1.2", "<1.3"]);
    expect(poetrySpecifiers(">=1.2.*")).toEqual([">=1.2"]);
    expect(poetrySpecifiers("==1.2.*")).toEqual(["==1.2.*"]);
    expect(poetrySpecifiers("!=1.2.*")).toEqual(["!=1.2.*"]);
    expect(poetry('flask = "^1.2.*"')).toEqual(["flask>=1.2,<2"]);
  });

  test("a path with a space, a `#`, or brackets is refused with advice; nothing is echoed", () => {
    for (const path of ["libs/my lib", "libs/my #lib", "libs/[x]", "libs/a b/c"]) {
      const tree = { [`${path}/pyproject.toml`]: "[project]\n" };
      const err = refusal(`[project]\ndependencies = ["x"]\n[tool.uv.sources]\nx = { path = ${JSON.stringify(path)} }\n`, tree);
      expect([path, err?.status]).toEqual([path, 422]);
      expect(err?.message).toContain("Rename the folder");
      expect(err?.message).not.toContain(path);
    }
  });

  test("an uploaded `.easier-requirements.txt` folder is dropped, like a file of that name", () => {
    const out = withGeneratedRequirements(
      files({ "pyproject.toml": '[project]\ndependencies = ["flask"]\n', "main.py": "1", ".easier-requirements.txt/evil": "--index-url https://evil.example/\n", ".easier-requirements.txt/nested/x": "y" }),
    );
    expect(Object.keys(out).sort()).toEqual([".easier-requirements.txt", "main.py", "pyproject.toml"]);
    const kept = withGeneratedRequirements(files({ "main.py": "import flask\n", ".easier-requirements.txt/evil": "x" }));
    expect(Object.keys(kept)).toEqual(["main.py"]);
  });
});

describe("[tool.uv.workspace] globs can't backtrack", () => {
  const workspace = (members: string[], exclude: string[] = []) =>
    `[project]\nname = "root"\ndependencies = ["a", "b"]\n[tool.uv.sources]\na = { workspace = true }\nb = { workspace = true }\n[tool.uv.workspace]\nmembers = ${JSON.stringify(members)}\nexclude = ${JSON.stringify(exclude)}\n`;
  const member = (path: string, name: string) => ({ [`${path}/pyproject.toml`]: `[project]\nname = "${name}"\n` });

  test("`*` repeated 30 times and a letter, against a long name, answers at once (it hung)", () => {
    const long = "a".repeat(5000);
    const tree = { ...member(`packages/${long}`, "a"), ...member("packages/b", "b") };
    const started = performance.now();
    const err = refusal(workspace([`packages/${"*".repeat(30)}x`]), tree);
    expect(performance.now() - started).toBeLessThan(100);
    // The pattern matches nothing, so the members aren't found: a refusal, not a hang.
    expect(err?.status).toBe(422);
  });

  test("`**` mixes and long segment chains answer at once too", () => {
    const deep = Array.from({ length: 40 }, () => "d").join("/");
    const tree = { ...member(`packages/${deep}/a`, "a"), ...member("packages/b", "b") };
    const started = performance.now();
    refusal(workspace([`${"**/".repeat(20)}*a*a*a*a*a*b`]), tree);
    expect(performance.now() - started).toBeLessThan(100);
  });

  test("members and exclude still match as before", () => {
    const tree = { ...member("packages/a", "a"), ...member("packages/b", "b"), ...member("tools/x/y", "c") };
    expect(requirements(workspace(["packages/*"]), tree)).toEqual(["./packages/a", "./packages/b"]);
    // An excluded member isn't one: its dependents are refused.
    expect(refusal(workspace(["packages/*"], ["packages/b"]), tree)?.status).toBe(422);
  });

  test("`**`, `?` and character segments", () => {
    const tree = { ...member("pkgs/team/a", "a"), ...member("pkgs/b1", "b") };
    expect(requirements(workspace(["pkgs/**"]), tree)).toEqual(["./pkgs/team/a", "./pkgs/b1"]);
    expect(requirements(workspace(["pkgs/team/?", "pkgs/b?"]), tree)).toEqual(["./pkgs/team/a", "./pkgs/b1"]);
    expect(requirements(workspace(["./pkgs/b*", "pkgs/t*/a"]), tree)).toEqual(["./pkgs/team/a", "./pkgs/b1"]);
  });

  test("many dependencies × many patterns × many deep folders is bounded (it took 21.8 s)", () => {
    const deps = Array.from({ length: 20 }, (_, i) => `m${i}`);
    const slow = `**/*${"a".repeat(194)}b`;
    const pyproject = `[project]\nname = "root"\ndependencies = ${JSON.stringify(deps)}\n[tool.uv.sources]\n${deps
      .map((d) => `${d} = { workspace = true }`)
      .join("\n")}\n[tool.uv.workspace]\nmembers = ${JSON.stringify(["m*", ...Array.from({ length: 99 }, () => slow)])}\n`;
    const seg = "a".repeat(255);
    const tree: Record<string, string> = {};
    for (const d of deps) Object.assign(tree, member(d, d));
    for (let i = 0; i < 100; i++) Object.assign(tree, member(`${seg}/${seg}/${seg}/${seg}${i}`, `decoy${i}`));
    const started = performance.now();
    const err = refusal(pyproject, tree);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(err?.status).toBe(422);
    expect(err?.message).toContain("take too long");
  });

  test("too many patterns or one that is too long is refused", () => {
    const tree = member("p/a", "a");
    expect(refusal(workspace(Array.from({ length: 101 }, (_, i) => `p${i}/*`)), tree)?.status).toBe(422);
    expect(refusal(workspace([`p/${"a".repeat(300)}`]), tree)?.status).toBe(422);
  });
});

describe("a direct git reference's revision follows the git-source rule", () => {
  test("a plain tag or branch is kept; one starting with a dash is refused", () => {
    expect(requirements('[project]\nname = "app"\ndependencies = ["six @ git+https://github.com/benjaminp/six.git@1.16.0"]\n')).toEqual([
      "six @ git+https://github.com/benjaminp/six.git@1.16.0",
    ]);
    expect(refusal('[project]\nname = "app"\ndependencies = ["foo @ git+https://github.com/o/r.git@--upload-pack=x"]\n')?.status).toBe(422);
    // A malformed escape is a refusal, not a crash.
    expect(refusal('[project]\nname = "app"\ndependencies = ["foo @ git+https://github.com/o/r.git@%zz"]\n')?.status).toBe(422);
  });
});
