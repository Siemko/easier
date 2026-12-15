import { describe, expect, test } from "bun:test";
import { type DropEntry, planUpload, readDropEntries, UPLOAD_LIMITS } from "./files.ts";

interface FakeFile {
  readonly name: string;
  readonly size: number;
}

/** A fake dropped tree: a string is a file, an object a folder. Folders answer `readEntries` in batches of 2. */
type Tree = { readonly [name: string]: Tree | number };

function entry(name: string, node: Tree | number, parent = ""): DropEntry<FakeFile> {
  const fullPath = `${parent}/${name}`;
  if (typeof node === "number") {
    return { isFile: true, isDirectory: false, name, fullPath, file: (ok) => ok({ name, size: node }) };
  }
  const children = Object.entries(node).map(([n, c]) => entry(n, c, fullPath));
  return {
    isFile: false,
    isDirectory: true,
    name,
    fullPath,
    createReader: () => {
      let at = 0;
      return {
        readEntries: (ok) => {
          ok(children.slice(at, at + 2));
          at += 2;
        },
      };
    },
  };
}

describe("dropped folders", () => {
  test("a dropped folder is walked like a picked one: paths from the drop, all batches, its name suggested", async () => {
    const drop = [entry("kpi-board", { "index.html": 10, "app.js": 20, css: { "site.css": 5 }, "logo.svg": 3 })];
    const { files, skipped } = await readDropEntries(drop);
    expect(skipped).toBe(0);
    expect(files.map((f) => f.relativePath).sort()).toEqual([
      "kpi-board/app.js",
      "kpi-board/css/site.css",
      "kpi-board/index.html",
      "kpi-board/logo.svg",
    ]);
    const plan = planUpload(files);
    expect(plan.kind).toBe("files");
    if (plan.kind !== "files") return;
    expect([...plan.files.keys()].sort()).toEqual(["app.js", "css/site.css", "index.html", "logo.svg"]);
    expect(plan.suggestedName).toBe("kpi-board");
  });

  test("dependency and VCS folders aren't walked, and local env files are left for the plan to skip", async () => {
    const drop = [entry("site", { "index.html": 1, node_modules: { a: { b: 1 } }, ".git": { HEAD: 1 }, ".env": 1 })];
    const { files, skipped } = await readDropEntries(drop);
    expect(skipped).toBe(2);
    const plan = planUpload(files);
    expect(plan.kind === "files" && [...plan.files.keys()]).toEqual(["index.html"]);
    expect(plan.kind === "files" && plan.skipped).toBe(1);
  });

  test("loose files keep their own names; a lone .html becomes the site", async () => {
    const { files } = await readDropEntries([entry("landing.html", 42)]);
    expect(files[0]?.relativePath).toBe("landing.html");
    const plan = planUpload(files);
    expect(plan.kind === "files" && [...plan.files.keys()]).toEqual(["index.html"]);
  });

  test("the walk stops just past the files limit instead of reading a huge tree", async () => {
    const big: Record<string, number> = {};
    for (let i = 0; i < UPLOAD_LIMITS.files + 50; i++) big[`f${i}.txt`] = 1;
    const { files, truncated } = await readDropEntries([entry("huge", big)]);
    expect(files.length).toBe(UPLOAD_LIMITS.files + 1);
    expect(truncated).toBe(true);
  });

  test("a walk cut short says so, even when the env files left out bring the rest under the limit", async () => {
    // Every file past the first is a local env file: the plan keeps one, but the drop held far more than the limit.
    const big: Record<string, number> = { "index.html": 1 };
    for (let i = 0; i < UPLOAD_LIMITS.files + 50; i++) big[`f${i}.local`] = 1;
    const { files, truncated } = await readDropEntries([entry("huge", big)]);
    expect(truncated).toBe(true);
    const plan = planUpload(files);
    expect(plan.kind === "files" && plan.files.size).toBe(1);
  });

  test("a drop that fits isn't truncated", async () => {
    const { truncated } = await readDropEntries([entry("site", { "index.html": 1 })]);
    expect(truncated).toBe(false);
  });

  test("two folders keep their own paths, so same-named files don't overwrite each other; no name is suggested", async () => {
    const { files } = await readDropEntries([
      entry("site-a", { "index.html": 1, "app.js": 1 }),
      entry("site-b", { "index.html": 2 }),
    ]);
    const plan = planUpload(files);
    expect(plan.kind).toBe("files");
    if (plan.kind !== "files") return;
    expect([...plan.files.keys()].sort()).toEqual(["site-a/app.js", "site-a/index.html", "site-b/index.html"]);
    expect(plan.files.get("site-b/index.html")?.size).toBe(2);
    expect(plan.suggestedName).toBe("");
  });

  test("loose files dropped with folders keep their paths", async () => {
    const { files } = await readDropEntries([
      entry("index.html", 1),
      entry("js", { "app.js": 1 }),
      entry("img", { "logo.png": 1 }),
    ]);
    const plan = planUpload(files);
    expect(plan.kind === "files" && [...plan.files.keys()].sort()).toEqual(["img/logo.png", "index.html", "js/app.js"]);
    expect(plan.kind === "files" && plan.suggestedName).toBe("");
  });

  test("two files with one deploy path are refused rather than one silently dropped", () => {
    const plan = planUpload([
      { name: "index.html", relativePath: "site/index.html" },
      { name: "index.html", relativePath: "site/index.html" },
    ]);
    expect(plan).toEqual({ kind: "clash", path: "index.html" });
  });
});
