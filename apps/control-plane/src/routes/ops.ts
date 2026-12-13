import { computeFunnel, formatFunnel, MAX_WEEKS } from "../funnel.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import { isOperator, operatorEmails } from "../operators.ts";

/** Operator-only reports (`EASIER_OPERATOR_EMAILS`): people only, never agents or service accounts. */
export function registerOpsRoutes(router: AppRouter, { store }: AppContext): void {
  // The activation funnel (docs/operations/funnel.md): `weeks` complete weeks (default 8), `drilldown=1` adds each
  // cohort user's milestones (emails), `format=text` the table scripts/ops/funnel.ts prints. It only reads.
  router.get("/v1/ops/funnel", "session", async ({ url, session }) => {
    if (session.actorType === "agent" || session.tokenKind === "service") {
      return jsonResponse({ error: "agents_cannot_read_ops" }, 403);
    }
    if (!isOperator(session.user.email)) return jsonResponse({ error: "operator_only" }, 403);
    const rawWeeks = url.searchParams.get("weeks") ?? "8";
    const weeks = Number(rawWeeks);
    if (!/^\d+$/.test(rawWeeks) || weeks < 1 || weeks > MAX_WEEKS) {
      return jsonResponse({ error: "invalid_weeks", message: `weeks must be 1 to ${MAX_WEEKS}` }, 400);
    }
    const report = await computeFunnel(store.db, {
      asOf: Date.now(),
      weeks,
      operators: operatorEmails(),
      drilldown: url.searchParams.get("drilldown") === "1",
    });
    if (url.searchParams.get("format") === "text") {
      return new Response(`${formatFunnel(report)}\n`, {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    return jsonResponse(report, 200, { "Cache-Control": "no-store" });
  });
}
