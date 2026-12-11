/**
 * Renders og/*.html into public/ with headless Chrome (macOS path; pass CHROME=/path/to/chrome elsewhere):
 *   bun og/render.ts
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const chrome = process.env["CHROME"] ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const dir = import.meta.dirname;
const targets = [
  { src: "og-image.html", out: "../public/og.png", size: "1200,630" },
  { src: "apple-touch-icon.html", out: "../public/apple-touch-icon.png", size: "180,180" },
];

for (const t of targets) {
  const proc = Bun.spawn(
    [
      chrome,
      "--headless=new",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      `--window-size=${t.size}`,
      "--virtual-time-budget=5000",
      `--screenshot=${join(dir, t.out)}`,
      pathToFileURL(join(dir, t.src)).href,
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  if ((await proc.exited) !== 0) throw new Error(`chrome failed for ${t.src}`);
  console.log(`wrote ${t.out}`);
}
