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
    expect(pythonSelectorMatches("!=3.12")).toBe(false);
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
    expect(text).toContain('# easier: flask: "^2.3 || ^3.0" has several alternatives');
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
    expect(err?.message).toContain('"libs/helpers"');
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
    expect(refusal('[tool.poetry.dependencies]\nhelpers = { path = "libs/helpers" }\n')?.message).toContain("libs/helpers");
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
    const withToken = refusal(uv('mylib = { git = "https://ghp_SECRET123:x-oauth-basic@github.com/org/mylib" }'));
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
      '[[tool.uv.index]]\nname = "pytorch"\nurl = "https://user:SECRET789@example.com/simple"\n',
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
    expect(refusal('[project]\ndependencies = ["flask"]\n[[tool.uv.index]]\nname = "corp"\nurl = "https://u:p@corp.example/simple"\ndefault = true\n')?.status).toBe(422);
    // Poetry: unknown source name, credentials in the URL.
    expect(refusal('[tool.poetry.dependencies]\ntorch = { version = "1", source = "nope" }\n')?.message).toContain("[[tool.poetry.source]]");
    expect(refusal('[tool.poetry.dependencies]\ntorch = { version = "1", source = "x" }\n[[tool.poetry.source]]\nname = "x"\nurl = "https://u:p@example.com/simple"\n')?.status).toBe(422);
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
