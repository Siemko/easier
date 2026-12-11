import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build, defineConfig, type Plugin } from "vite";
import solid from "vite-plugin-solid";

const ROOT_MARKER = '<div id="root"></div>';
const LD_MARKER = "</head>";

/**
 * After the client build, renders the landing page on the server and writes it into dist/index.html, so crawlers and
 * link-preview bots that don't run JavaScript see the real page. The app clears #root and renders normally on load.
 */
function prerenderLanding(): Plugin {
  let outDir = "dist";
  return {
    name: "easier:prerender-landing",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      const ssrDir = mkdtempSync(join(tmpdir(), "easier-prerender-"));
      try {
        await build({
          configFile: false,
          root: import.meta.dirname,
          logLevel: "warn",
          plugins: [solid({ ssr: true })],
          // Self-contained bundle: it runs from a temp dir, where node_modules can't be resolved.
          ssr: { noExternal: true },
          build: {
            ssr: "src/entry-prerender.tsx",
            outDir: ssrDir,
            emptyOutDir: true,
            rollupOptions: { output: { entryFileNames: "entry.mjs" } },
          },
        });
        const { renderLanding } = (await import(pathToFileURL(join(ssrDir, "entry.mjs")).href)) as {
          renderLanding: () => { html: string; structuredData: readonly unknown[] };
        };
        const { html, structuredData } = renderLanding();

        const indexPath = join(outDir, "index.html");
        const index = readFileSync(indexPath, "utf8");
        if (!index.includes(ROOT_MARKER)) throw new Error(`prerender: ${ROOT_MARKER} not found in index.html`);
        const ld = structuredData
          .map((d) => `    <script type="application/ld+json">${JSON.stringify(d).replace(/</g, "\\u003c")}</script>\n`)
          .join("");
        writeFileSync(
          indexPath,
          index.replace(ROOT_MARKER, `<div id="root">${html}</div>`).replace(LD_MARKER, `${ld}  ${LD_MARKER}`),
        );
      } finally {
        rmSync(ssrDir, { recursive: true, force: true });
      }
    },
  };
}

export default defineConfig({
  plugins: [solid(), prerenderLanding()],
  server: {
    port: 3000,
  },
});
