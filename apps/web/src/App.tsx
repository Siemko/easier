import { createSignal, For } from "solid-js";
import { INITIAL_APPS, formatAppUrl } from "./apps.ts";

export function App() {
  const [apps] = createSignal(INITIAL_APPS);

  return (
    <main style={{ "font-family": "system-ui, sans-serif", "max-width": "760px", margin: "3rem auto", padding: "0 1.5rem" }}>
      <h1>Easier</h1>
      <p>Deploy, secure, and share Small Software on AWS like a Google Doc.</p>
      <section>
        <h2>My Apps</h2>
        <ul>
          <For each={apps()}>
            {(app) => (
              <li style={{ "margin-bottom": "0.75rem" }}>
                <strong>{app.name}</strong> — <code>{formatAppUrl(app)}</code> ({app.visibility} · {app.state})
              </li>
            )}
          </For>
        </ul>
      </section>
    </main>
  );
}
