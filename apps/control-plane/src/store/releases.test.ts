import { describe, expect, test } from "bun:test";
import type { DeployFiles } from "../files.ts";
import { releaseNeedsWebSockets } from "./releases.ts";

const enc = new TextEncoder();
const files = (input: Record<string, string>): DeployFiles =>
  Object.fromEntries(Object.entries(input).map(([path, text]) => [path, enc.encode(text)]));

describe("releaseNeedsWebSockets", () => {
  test("a Python release listing streamlit or gradio as a requirement needs WebSockets", () => {
    const cases = [
      "streamlit\n",
      "streamlit==1.40.0\n",
      "Streamlit>=1.30\n",
      "pandas\nstreamlit[snowflake]~=1.40\n",
      "  gradio  \n",
      "gradio>=4.0 ; python_version >= '3.10'\n",
      "streamlit @ https://example.com/streamlit.whl\n",
      "numpy\r\nstreamlit==1.2\r\n",
    ];
    for (const requirements of cases) {
      expect([requirements, releaseNeedsWebSockets(files({ "app.py": "print('hi')\n", "requirements.txt": requirements }))]).toEqual([
        requirements,
        true,
      ]);
    }
  });

  test("other packages, comments and look-alikes don't", () => {
    const cases = [
      "streamlit-aggrid==1.0\n",
      "gradio_client\n",
      "gradio-client==1.0\n",
      "# streamlit\nflask\n",
      "flask  # not streamlit\n",
      "streamlitish\n",
      "",
    ];
    for (const requirements of cases) {
      expect([requirements, releaseNeedsWebSockets(files({ "app.py": "print('hi')\n", "requirements.txt": requirements }))]).toEqual([
        requirements,
        false,
      ]);
    }
  });

  test("pyproject.toml dependencies: PEP 621 strings and Poetry keys", () => {
    const yes = [
      '[project]\nname = "x"\ndependencies = ["streamlit>=1.30", "pandas"]\n',
      "[project]\ndependencies = [\n  'gradio',\n]\n",
      '[project]\ndependencies = ["Streamlit[extras]==1.40"]\n',
      '[tool.poetry.dependencies]\npython = "^3.12"\nstreamlit = "^1.30"\n',
      '[tool.poetry.dependencies]\ngradio = { version = "^4.0" }\n',
    ];
    for (const pyproject of yes) {
      expect([pyproject, releaseNeedsWebSockets(files({ "app.py": "x = 1\n", "pyproject.toml": pyproject }))]).toEqual([
        pyproject,
        true,
      ]);
    }
    const no = [
      '[project]\nname = "streamlit-report"\ndependencies = ["flask"]\n',
      '[project]\ndependencies = ["streamlit-aggrid>=1", "gradio_client"]\n',
      '[project]\n# dependencies = ["streamlit"]\ndependencies = ["flask"]\n',
    ];
    for (const pyproject of no) {
      expect([pyproject, releaseNeedsWebSockets(files({ "app.py": "x = 1\n", "pyproject.toml": pyproject }))]).toEqual([
        pyproject,
        false,
      ]);
    }
  });

  test("pyproject.toml: only dependency entries count, in every table that lists them", () => {
    const yes = [
      '[project]\noptional-dependencies = { ui = ["streamlit"] }\n',
      '[project.optional-dependencies]\nui = [\n  "pandas",\n  "streamlit>=1.30",  # the page\n]\n',
      '[dependency-groups]\ndev = ["pytest"]\napp = ["gradio"]\n',
      '[tool.poetry.group.ui.dependencies]\nstreamlit = "^1.30"\n',
      '[tool.poetry.dev-dependencies]\nGradio = "*"\n',
      '[ project ]\ndependencies = [\n  "flask",\n  "gradio[oauth]",\n]\n',
      '[tool.uv]\ndev-dependencies = ["streamlit"]\n',
    ];
    for (const pyproject of yes) {
      expect([pyproject, releaseNeedsWebSockets(files({ "app.py": "x = 1\n", "pyproject.toml": pyproject }))]).toEqual([
        pyproject,
        true,
      ]);
    }
    const no = [
      '[project]\nname = "x"\ndescription = "Streamlit alternative"\ndependencies = ["flask"]\n',
      '[project]\nname = "x"\nkeywords = ["gradio", "streamlit"]\n',
      '[project]\nname = "streamlit"\ndependencies = ["flask"]\n',
      '[project]\nname = "x"\ndependencies = ["flask"]\n[tool.x]\nstreamlit = "skip"\ngradio = { enabled = false }\n',
      '[tool.poetry]\nname = "gradio"\ndescription = "streamlit"\n[tool.poetry.dependencies]\nflask = "*"\n',
      '[tool.poetry.dependencies]\nflask = "streamlit"\n',
      '[tool.other.dependencies]\nstreamlit = "1"\n',
      '[project.urls]\nHomepage = "https://example.com/streamlit"\n',
      '[project]\ndescription = """\nstreamlit\n"""\ndependencies = ["flask"]\n',
      // A group named streamlit, and a reference to it, aren't the package.
      '[project]\noptional-dependencies = { "streamlit" = ["flask"] }\n',
      '[dependency-groups]\nweb = [{include-group = "streamlit"}]\nstreamlit = ["flask"]\n',
      '[dependency-groups]\nweb = [{"include-group" = "streamlit"}]\nstreamlit = ["flask"]\n',
      "[dependency-groups]\nweb = [{'include-group' = 'streamlit'}]\nstreamlit = ['flask']\n",
    ];
    for (const pyproject of no) {
      expect([pyproject, releaseNeedsWebSockets(files({ "app.py": "x = 1\n", "pyproject.toml": pyproject }))]).toEqual([
        pyproject,
        false,
      ]);
    }
  });

  test("a # inside a pyproject string isn't a comment, and a real comment still is", () => {
    const hash = '[project]\ndescription = "uses # signs"\ndependencies = ["flask", "streamlit"]\n';
    expect(releaseNeedsWebSockets(files({ "app.py": "x = 1\n", "pyproject.toml": hash }))).toBe(true);
    const comment = '[project]\ndependencies = ["flask"]  # "streamlit" later\n';
    expect(releaseNeedsWebSockets(files({ "app.py": "x = 1\n", "pyproject.toml": comment }))).toBe(false);
  });

  test("a top-level .py file importing them counts, without any requirements file", () => {
    const yes = [
      "import streamlit as st\nst.title('hi')\n",
      "import streamlit\n",
      "import os, streamlit as st\n",
      "from streamlit import title\n",
      "    import gradio as gr\n",
      "from gradio import Blocks\n",
      "import streamlit.web.cli\n",
    ];
    for (const source of yes) {
      expect([source, releaseNeedsWebSockets(files({ "app.py": source }))]).toEqual([source, true]);
    }
    expect(releaseNeedsWebSockets(files({ "app.py": "x = 1\n", "pages.py": "import gradio as gr\n" }))).toBe(true);
    const no = [
      "import streamlit_aggrid\n",
      "import gradio_client\n",
      "# import streamlit\nprint('hi')\n",
      "print('import streamlit')\n",
      "from flask import Flask\n",
    ];
    for (const source of no) {
      expect([source, releaseNeedsWebSockets(files({ "app.py": source }))]).toEqual([source, false]);
    }
  });

  test("Python strings and comments are not code", () => {
    const no = [
      '"""\nimport streamlit\n"""\nprint("hi")\n',
      "'''\nfrom gradio import Blocks\n'''\n",
      'def f():\n    """Run it.\n\n    import streamlit as st\n    """\n    return 1\n',
      'x = "import streamlit"\n',
      "x = '''a\nimport streamlit\nb'''\n",
      'print("a # b")  # import streamlit\n',
    ];
    for (const source of no) {
      expect([source, releaseNeedsWebSockets(files({ "app.py": source }))]).toEqual([source, false]);
    }
    const yes = [
      '"#"; import streamlit\n',
      'x = "#"\nimport streamlit as st\n',
      '"""doc"""\nimport streamlit\n',
      '"""doc"""; import gradio\n',
      "x = 'it\\'s'\nimport gradio\n",
      'x = "unterminated\nimport streamlit\n',
    ];
    for (const source of yes) {
      expect([source, releaseNeedsWebSockets(files({ "app.py": source }))]).toEqual([source, true]);
    }
  });

  test("only top-level files are read for imports, and only server releases count", () => {
    expect(releaseNeedsWebSockets(files({ "app.py": "x = 1\n", "pages/one.py": "import streamlit\n" }))).toBe(false);
    // No server entrypoint: a static release, whatever its files say.
    expect(releaseNeedsWebSockets(files({ "index.html": "<p>hi</p>", "requirements.txt": "streamlit\n" }))).toBe(false);
    // A root index.html makes index.js a browser script, not a server entrypoint.
    expect(releaseNeedsWebSockets(files({ "index.html": "<p>hi</p>", "index.js": "x", "requirements.txt": "gradio\n" }))).toBe(false);
  });

  test("binary files are never read as text", () => {
    const binary = { "app.py": new Uint8Array([0, 105, 109, 112, 111, 114, 116, 32, 115, 116, 114, 101, 97, 109, 108, 105, 116]) };
    expect(releaseNeedsWebSockets(binary)).toBe(false);
  });
});
