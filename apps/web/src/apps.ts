import type { AppState, Visibility } from "@easier/schema";

export interface AppSummary {
  readonly id: string;
  readonly name: string;
  readonly hostname: string;
  readonly visibility: Visibility;
  readonly state: AppState;
}

export const INITIAL_APPS: readonly AppSummary[] = [
  {
    id: "app_01",
    name: "PR Turnaround Tracker",
    hostname: "pr-tracker.apps.acme.com",
    visibility: "org",
    state: "active",
  },
  {
    id: "app_02",
    name: "Q3 Prototype Mock",
    hostname: "q3-proto-7f2a.easierapps.dev",
    visibility: "restricted",
    state: "sleeping",
  },
];

export function formatAppUrl(app: AppSummary): string {
  return `https://${app.hostname}`;
}
