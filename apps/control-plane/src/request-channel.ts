import { AsyncLocalStorage } from "node:async_hooks";
import type { TokenKind } from "./store/tokens.ts";

/**
 * How an authenticated request came in, by the kind of credential it used: the dashboard's cookie session, a CLI
 * token, an agent token (the MCP server) or a service token. Recorded on releases for the activation funnel
 * (docs/operations/funnel.md); nothing else.
 */
export type RequestChannel = "dashboard" | "cli" | "agent" | "service";

const CHANNELS: Record<TokenKind, RequestChannel> = {
  session: "dashboard",
  cli: "cli",
  agent: "agent",
  service: "service",
};

const storage = new AsyncLocalStorage<RequestChannel>();

/** Runs `fn` (an authenticated request's handler) with its channel available to the store. */
export function withRequestChannel<T>(kind: TokenKind, fn: () => T): T {
  return storage.run(CHANNELS[kind], fn);
}

/** The current request's channel; '' outside an authenticated request (background work, webhooks, scripts). */
export function currentRequestChannel(): RequestChannel | "" {
  return storage.getStore() ?? "";
}
