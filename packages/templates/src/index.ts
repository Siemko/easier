/**
 * Starter templates: small, working apps a new user can have live (and shared) in their first minute. One registry
 * for every surface: the control plane lists them (`GET /v1/templates`) and deploys one into a new private app
 * (`POST /v1/templates/:id/deploy`, used by the dashboard's gallery and the MCP server's `deploy_template`), and the
 * CLI bundles them for `easier init <template>`, which writes the files into a folder to edit and `easier deploy`.
 *
 * Each template's files live under `packages/templates/files/<id>/` as ordinary files (run them locally: open the
 * HTML, or `bun server.ts`); `bun run generate` copies them into `files.generated.ts`. Templates use only what every
 * Easier environment already serves: static files, and Bun server apps (with SQLite at `$EASIER_DB_PATH`, which run
 * on the container runtime). A Streamlit template waits for the runtime to start Streamlit (and serve WebSockets
 * outside the container tier); see docs/operations/templates.md.
 */
import { TEMPLATE_FILES } from "./files.generated.ts";

export type TemplateId = "prototype" | "csv-dashboard" | "form-sqlite" | "webhook-logger";

/**
 * What a template needs from the environment: `static` is served as files (live as soon as it's uploaded); `server`
 * is built and run (Lambda or the container runtime: a few minutes the first time); `sqlite` is a server app with a
 * database, which runs on the container runtime.
 */
export type TemplateRuntime = "static" | "server" | "sqlite";

export interface TemplateInfo {
  readonly id: TemplateId;
  readonly name: string;
  /** One line for a gallery card. */
  readonly summary: string;
  readonly runtime: TemplateRuntime;
  /** The new app's name starts with this (a short random suffix keeps it unique). */
  readonly slug: string;
  /** What to do once it's live, in order (plain sentences). */
  readonly next_steps: readonly string[];
  /** The file to open first when customizing it. */
  readonly main_file: string;
}

export interface Template extends TemplateInfo {
  /** Path → text content. Every template is text only. */
  readonly files: Readonly<Record<string, string>>;
}

const INFO: readonly TemplateInfo[] = [
  {
    id: "prototype",
    name: "Prototype page",
    summary: "A one-page prototype to share for feedback. Live in seconds.",
    runtime: "static",
    slug: "prototype",
    main_file: "index.html",
    next_steps: [
      "Share it with a teammate (or your organization) so they can open it.",
      "Edit index.html with your idea and deploy again: the link stays the same.",
    ],
  },
  {
    id: "csv-dashboard",
    name: "Dashboard from a CSV",
    summary: "Totals, a bar chart and a sortable table drawn from data.csv.",
    runtime: "static",
    slug: "csv-dashboard",
    main_file: "data.csv",
    next_steps: [
      "Replace data.csv with your own export (the first row is the header) and deploy again.",
      "Share it: everyone you share it with sees the same numbers, signed in.",
    ],
  },
  {
    id: "form-sqlite",
    name: "Form → SQLite",
    summary: "A form that saves answers in a database, with a CSV download.",
    runtime: "sqlite",
    slug: "form",
    main_file: "server.ts",
    next_steps: [
      "Share it with the people who should fill it in; each answer is saved with their email.",
      "Only you and the people you make editors see the answers and the CSV; everyone else just sends the form.",
      "Change FIELDS at the top of server.ts to ask your own questions.",
    ],
  },
  {
    id: "webhook-logger",
    name: "Webhook logger",
    summary: "See exactly what a service's webhooks send. Signed requests only.",
    runtime: "sqlite",
    slug: "webhooks",
    main_file: "server.ts",
    next_steps: [
      "Set WEBHOOK_SECRET on the app's page, then point a service's webhook at /hooks/incoming with the same secret.",
      "Use “Send a test event” on the app to see an entry right away.",
    ],
  },
];

export const TEMPLATES: readonly Template[] = INFO.map((info) => {
  const files = TEMPLATE_FILES[info.id];
  if (!files) throw new Error(`template ${info.id} has no files (run \`bun run generate\` in packages/templates)`);
  return { ...info, files };
});

export const TEMPLATE_IDS: readonly TemplateId[] = TEMPLATES.map((t) => t.id);

export function findTemplate(id: string): Template | undefined {
  return TEMPLATES.find((t) => t.id === id);
}

/** A template without its files (lists). */
export function templateInfo(t: Template): TemplateInfo {
  const { files: _files, ...info } = t;
  return info;
}
