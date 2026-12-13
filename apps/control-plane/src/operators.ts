/**
 * Operators: the people who run this deployment, by email (`EASIER_OPERATOR_EMAILS`, comma-separated; empty or unset is
 * nobody). They may read operator-only reports (GET /v1/ops/…) and get the weekly funnel email; they are left out of
 * the activation funnel. Read on every call, so a changed task definition applies without code changes.
 */
export function operatorEmails(env: Readonly<Record<string, string | undefined>> = process.env): ReadonlySet<string> {
  return new Set(
    (env["EASIER_OPERATOR_EMAILS"] ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.includes("@")),
  );
}

export function isOperator(email: string, env?: Readonly<Record<string, string | undefined>>): boolean {
  return operatorEmails(env).has(email.trim().toLowerCase());
}

/** Whether a session may read the operator-only reports: an operator's own session or CLI token, never an agent's. */
export function canReadOps(session: {
  readonly user: { readonly email: string };
  readonly actorType: "human" | "agent";
  readonly tokenKind: string;
}): boolean {
  return session.actorType !== "agent" && session.tokenKind !== "service" && isOperator(session.user.email);
}
