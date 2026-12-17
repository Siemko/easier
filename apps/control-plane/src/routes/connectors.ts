import { optionalString, optionalStringArray, readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import type { ConnectorRecord } from "../store/index.ts";

/** Security (C4): Require https:// and block SSRF targets (localhost, metadata, private IPs). */
function connectorTargetError(targetBaseUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(targetBaseUrl);
  } catch {
    return "invalid_target_base_url";
  }
  const h = parsed.hostname.toLowerCase();
  const isBlockedHost =
    parsed.protocol !== "https:" ||
    h === "localhost" ||
    h.endsWith(".internal") ||
    h.startsWith("127.") ||
    h.startsWith("169.254.") ||
    h.startsWith("10.") ||
    h.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    h.includes(":");
  return isBlockedHost ? "connector_target_must_be_public_https" : null;
}

/**
 * Whether connectors can be used here: off on a production deployment unless `EASIER_CONNECTORS=true`, on elsewhere
 * (`false` turns them off anywhere). On the hosted cloud they are "coming soon": apps there can't reach the proxy (its URL
 * is the IAP's local one) and one environment-wide caller secret can't tell apps apart, so nobody should be asked for
 * a third-party credential yet. Read on every request, like billing's switch.
 */
export function connectorsAvailable(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const flag = env["EASIER_CONNECTORS"]?.trim();
  if (flag === "true") return true;
  if (flag === "false") return false;
  return env["NODE_ENV"] !== "production";
}

const COMING_SOON_MESSAGE =
  "Connectors are coming soon: apps here can't call them yet. Tell us which APIs you need (Connectors → Missing something?).";

export function registerConnectorRoutes(router: AppRouter, { store, sse, config }: AppContext): void {
  const comingSoon = () => jsonResponse({ error: "connectors_coming_soon", message: COMING_SOON_MESSAGE }, 404);
  const withProxyUrl = (c: ConnectorRecord) => ({
    ...c,
    proxy_url: `http://127.0.0.1:${config.iapPort}/__easier/connectors/${c.name}`,
  });

  router.get("/v1/connectors", "session", async ({ session }) => {
    if (!connectorsAvailable()) {
      return jsonResponse({ env_id: store.defaultEnvId, available: false, message: COMING_SOON_MESSAGE, connectors: [] });
    }
    const connectors = (await store.connectors.list(session.user.id)).map(withProxyUrl);
    return jsonResponse({ env_id: store.defaultEnvId, available: true, connectors });
  });

  router.post("/v1/connectors", "session", async ({ req, session }) => {
    if (!connectorsAvailable()) return comingSoon();
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_create_connectors" }, 403);
    const body = await readJson<{
      name: string;
      target_base_url: string;
      allowed_methods: string[];
      allowed_path_prefixes: string[];
      auth_header_name: string;
      auth_header_prefix: string;
      docs: string;
      secret_value: string;
    }>(req);
    if (
      typeof body?.name !== "string" ||
      !body.name ||
      typeof body.target_base_url !== "string" ||
      !body.target_base_url
    ) {
      return jsonResponse({ error: "name and target_base_url required" }, 400);
    }
    const targetError = connectorTargetError(body.target_base_url);
    if (targetError) return jsonResponse({ error: targetError }, 400);

    const connector = await store.connectors.upsert({
      name: body.name,
      owner_user_id: session.user.id,
      target_base_url: body.target_base_url,
      allowed_methods: optionalStringArray(body.allowed_methods),
      allowed_path_prefixes: optionalStringArray(body.allowed_path_prefixes),
      auth_header_name: optionalString(body.auth_header_name),
      auth_header_prefix: optionalString(body.auth_header_prefix),
      docs: optionalString(body.docs),
      secret_value: optionalString(body.secret_value),
    });
    sse.broadcast({ type: "connector.upsert", connector }, connector.env_id);
    return jsonResponse({ connector: withProxyUrl(connector) }, 201);
  });

  for (const action of ["revoke", "enable"] as const) {
    router.post(`/v1/connectors/:name/${action}`, "session", async ({ params, session }) => {
      if (!connectorsAvailable()) return comingSoon();
      if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_modify_connectors" }, 403);
      const updated = await store.connectors.setRevoked(params["name"]!, action === "revoke", session.user.id);
      if (!updated) return jsonResponse({ error: "connector_not_found" }, 404);
      sse.broadcast({ type: "connector.upsert", connector: updated }, updated.env_id);
      return jsonResponse({ connector: updated });
    });
  }
}
