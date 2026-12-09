import type { AclGrant, AppRole, AppState, Visibility } from "@easier/schema";

export interface AppSummary {
  readonly id: string;
  readonly slug: string;
  readonly hostname: string;
  readonly url: string;
  readonly owner_email: string;
  readonly org_domain: string;
  readonly visibility: Visibility;
  readonly state: AppState;
  readonly role: AppRole;
  readonly active_release_id: string;
  readonly acl_epoch: number;
  readonly grants: readonly AclGrant[];
}

export interface ApprovalSummary {
  readonly id: string;
  readonly app_id: string;
  readonly app_slug: string;
  readonly requested_by_email: string;
  readonly actor_type: "human" | "agent";
  readonly action_kind: string;
  readonly status: string;
  readonly payload?: {
    readonly target_visibility?: Visibility;
    readonly current_visibility?: Visibility;
  };
}

export interface UserSummary {
  readonly id: string;
  readonly email: string;
  readonly display_name: string;
  readonly org_domain: string;
}

export const CONTROL_PLANE_URL = "http://localhost:4000";

export function formatAppUrl(app: Pick<AppSummary, "hostname" | "url">): string {
  return app.url || `http://${app.hostname}:8080`;
}

export const SAMPLE_PROTOTYPE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Team KPI Pulse</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 680px; margin: 3rem auto; padding: 0 1.25rem; color: #111827; }
    .pill { display: inline-block; background: #dbeafe; color: #1d4ed8; padding: 0.25rem 0.65rem; border-radius: 999px; font-size: 0.85rem; }
    .card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 1.25rem; margin-top: 1.25rem; }
  </style>
</head>
<body>
  <span class="pill">Protected by Easier IAP</span>
  <h1>Team KPI Pulse</h1>
  <p>Deployed with zero AWS config. Checking your Easier identity headers live:</p>
  <div class="card">
    <strong>Signed-in User:</strong>
    <pre id="whoami">Loading /__easier/whoami ...</pre>
  </div>
  <script>
    fetch('/__easier/whoami').then(r => r.json()).then(data => {
      document.getElementById('whoami').textContent = JSON.stringify(data, null, 2);
    });
  </script>
</body>
</html>`;
