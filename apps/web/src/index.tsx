import { render } from "solid-js/web";
// Fonts are served from our own origin, not Google Fonts (which would send visitors' IP addresses to Google).
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "./styles.css";
import { App } from "./App.tsx";

const root = document.getElementById("root");
if (root) {
  // The landing page is pre-rendered into #root for crawlers (vite.config.ts); the app replaces it.
  root.textContent = "";
  render(() => <App />, root);
}
