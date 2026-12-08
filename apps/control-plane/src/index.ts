import { CONTROL_PLANE_TABLES } from "@easier/db";

export function handleControlPlaneRequest(req: Request): Response {
  const url = new URL(req.url);

  if (url.pathname === "/healthz") {
    return Response.json({
      ok: true,
      service: "easier-control-plane",
      version: "0.0.1",
    });
  }

  if (url.pathname === "/v1/meta") {
    return Response.json({
      service: "easier-control-plane",
      tables: CONTROL_PLANE_TABLES.length,
      hostedAppDomain: process.env["EASIER_HOSTED_APP_DOMAIN"] ?? "easierapps.dev",
    });
  }

  if (url.pathname.startsWith("/v1/dataplane/environments/") && url.pathname.endsWith("/stream")) {
    const body = new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(
          encoder.encode(`event: snapshot\ndata: ${JSON.stringify({ routes: [], acls: [] })}\n\n`),
        );
        controller.close();
      },
    });
    return new Response(body, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      },
    });
  }

  return Response.json({ error: "not_found" }, { status: 404 });
}

if (import.meta.main) {
  const port = Number(process.env["CONTROL_PLANE_PORT"] ?? 4000);
  Bun.serve({
    port,
    fetch: handleControlPlaneRequest,
  });
  console.log(`easier control-plane listening on http://localhost:${port}`);
}
