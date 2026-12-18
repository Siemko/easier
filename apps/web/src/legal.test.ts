import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// /terms and /privacy are static pages in public/, served by explicit rewrites ahead of the SPA fallback.
const read = (path: string) => readFileSync(join(import.meta.dir, path), "utf8");
const pages = { terms: read("../public/terms.html"), privacy: read("../public/privacy.html") };
const vercel = JSON.parse(read("../vercel.json")) as { rewrites: { source: string; destination: string }[] };

describe("legal pages", () => {
  test("are served at /terms and /privacy before the SPA fallback", () => {
    const sources = vercel.rewrites.map((r) => r.source);
    const fallback = sources.indexOf("/(.*)");
    expect(fallback).toBe(sources.length - 1);
    for (const name of ["terms", "privacy"] as const) {
      expect(vercel.rewrites).toContainEqual({ source: `/${name}`, destination: `/${name}.html` });
    }
  });

  test("are complete pages that load nothing from third parties", () => {
    for (const html of Object.values(pages)) {
      expect(html).toStartWith("<!doctype html>");
      expect(html).toContain('<meta name="viewport"');
      expect(html).toContain('href="/legal.css"');
      expect(html).not.toMatch(/<script\b/i);
      expect(html).not.toMatch(/(src|href)="https?:\/\/(?!www\.easier\.sh|api\.easier\.sh|github\.com|polar\.sh)/);
    }
  });

  test("the site loads its fonts from our own origin, as the privacy policy says (not Google Fonts)", () => {
    expect(read("../index.html")).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
    expect(read("index.tsx")).toContain('import "@fontsource/inter/400.css"');
    expect(pages.privacy).toContain("load no third-party scripts, fonts or trackers");
  });

  test("link to each other", () => {
    expect(pages.terms).toContain('href="/privacy"');
    expect(pages.privacy).toContain('href="/terms"');
  });

  test("the landing page links to both, in the footer and the sign-in dialog", () => {
    const landing = read("LandingPage.tsx");
    expect(landing.match(/href="\/terms"/g)?.length).toBe(2);
    expect(landing.match(/href="\/privacy"/g)?.length).toBe(2);
  });

  // Fails on purpose until every drafting placeholder is filled in: the pages must not go live half-written.
  test("have no drafting placeholders left", () => {
    for (const [name, html] of Object.entries(pages)) {
      const todos = [...html.matchAll(/<mark class="todo">([\s\S]*?)<\/mark>/g)].map((m) => m[1]!.replace(/\s+/g, " "));
      expect({ page: name, todos }).toEqual({ page: name, todos: [] });
    }
  });
});
