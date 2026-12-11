/**
 * How a route authenticates its caller:
 * - `public`: no credentials required (the handler may still check its own, e.g. webhook signatures)
 * - `session`: a user session (bearer token or cookie); cookie-authenticated mutations must pass the Origin check
 * - `dataplane`: an environment's data-plane token presented by its IAPs. It resolves to exactly one environment: a
 *   route with an `:envId` parameter is refused (403) for any other, and routes without one check the environment of
 *   what they touch themselves (`RouteContext.dataplane.envId`)
 */
export type AuthMode = "public" | "session" | "dataplane";

/** The authenticated caller of a `dataplane` route. */
export interface DataPlaneCaller {
  /** The one environment the caller may act for; null only in local development without any data-plane token. */
  readonly envId: string | null;
  /** How it authenticated: its environment's token, the deprecated shared token, or nothing (development). */
  readonly via: "env_token" | "legacy_shared_token" | "development";
  /** For logs: the token's display prefix (`edp_…`), `shared` or `development`. Never the token. */
  readonly prefix: string;
  /**
   * Whether the credential is still valid for the same environment (a revocation may have committed since): a stream
   * re-checks it once it is subscribed, so a revocation can't slip between authentication and subscription.
   */
  readonly recheck: () => Promise<boolean>;
}

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface RouteContext<S, A extends AuthMode = AuthMode> {
  readonly req: Request;
  readonly url: URL;
  /** Decoded `:name` path segments. */
  readonly params: Readonly<Record<string, string>>;
  readonly session: A extends "session" ? S : null;
  readonly dataplane: A extends "dataplane" ? DataPlaneCaller : null;
}

export type RouteHandler<S, A extends AuthMode> = (ctx: RouteContext<S, A>) => Response | Promise<Response>;

export interface Route<S> {
  readonly method: Method;
  readonly pattern: string;
  readonly auth: AuthMode;
  readonly handler: RouteHandler<S, AuthMode>;
  readonly segments: readonly string[];
}

export type RouteMatch<S> =
  | { readonly kind: "found"; readonly route: Route<S>; readonly params: Record<string, string> }
  | { readonly kind: "method_not_allowed"; readonly allow: readonly Method[] }
  | { readonly kind: "not_found" };

/** Exact split: `//` yields an empty segment and a trailing `/` doesn't match, like anchored regexes. */
function splitPath(path: string): string[] {
  return path.replace(/^\//, "").split("/");
}

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Minimal method + path router. Patterns are `/`-separated literals and `:name` captures, each matching exactly
 * one segment. Matching is by specificity, so registration order doesn't matter.
 */
export class Router<S> {
  private readonly routes: Route<S>[] = [];

  on<A extends AuthMode>(method: Method, pattern: string, auth: A, handler: RouteHandler<S, A>): this {
    const segments = splitPath(pattern);
    const shape = (segs: readonly string[]) => segs.map((s) => (s.startsWith(":") ? ":" : s)).join("/");
    const duplicate = this.routes.find((r) => r.method === method && shape(r.segments) === shape(segments));
    if (duplicate) throw new Error(`Duplicate route ${method} ${pattern}`);
    this.routes.push({ method, pattern, auth, handler: handler as RouteHandler<S, AuthMode>, segments });
    return this;
  }

  get<A extends AuthMode>(pattern: string, auth: A, handler: RouteHandler<S, A>): this {
    return this.on("GET", pattern, auth, handler);
  }

  post<A extends AuthMode>(pattern: string, auth: A, handler: RouteHandler<S, A>): this {
    return this.on("POST", pattern, auth, handler);
  }

  put<A extends AuthMode>(pattern: string, auth: A, handler: RouteHandler<S, A>): this {
    return this.on("PUT", pattern, auth, handler);
  }

  patch<A extends AuthMode>(pattern: string, auth: A, handler: RouteHandler<S, A>): this {
    return this.on("PATCH", pattern, auth, handler);
  }

  delete<A extends AuthMode>(pattern: string, auth: A, handler: RouteHandler<S, A>): this {
    return this.on("DELETE", pattern, auth, handler);
  }

  /**
   * Finds the route for `method` + `path`. When several patterns match, the one with the most literal segments
   * wins (`/v1/apps/new` beats `/v1/apps/:id`). HEAD is not mapped to GET: several GET routes have side effects.
   */
  match(method: string, path: string): RouteMatch<S> {
    const segments = splitPath(path);
    const allow = new Set<Method>();
    let best: { route: Route<S>; params: Record<string, string>; literals: number } | null = null;
    for (const route of this.routes) {
      const params = matchSegments(route.segments, segments);
      if (!params) continue;
      if (route.method !== method) {
        allow.add(route.method);
        continue;
      }
      const literals = route.segments.filter((s) => !s.startsWith(":")).length;
      if (!best || literals > best.literals) best = { route, params, literals };
    }
    if (best) return { kind: "found", route: best.route, params: best.params };
    return allow.size > 0 ? { kind: "method_not_allowed", allow: [...allow] } : { kind: "not_found" };
  }
}

function matchSegments(pattern: readonly string[], path: readonly string[]): Record<string, string> | null {
  if (pattern.length !== path.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const expected = pattern[i]!;
    const actual = path[i]!;
    if (expected.startsWith(":")) {
      const decoded = decodeSegment(actual);
      if (decoded === null || decoded === "") return null;
      params[expected.slice(1)] = decoded;
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}
