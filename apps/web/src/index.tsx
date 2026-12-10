import { render } from "solid-js/web";
import "./styles.css";
import { App } from "./App.tsx";

const root = document.getElementById("root");
if (root) {
  // The landing page is pre-rendered into #root for crawlers (vite.config.ts); the app replaces it.
  root.textContent = "";
  render(() => <App />, root);
}
