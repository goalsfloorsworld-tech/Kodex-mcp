import { runAllChecks } from "@/lib/checks";
import { constantTimeEqual } from "@/lib/checks/unlock";

export const runtime = "nodejs";
export const maxDuration = 30;
export const dynamic = "force-dynamic";

/**
 * Public by design, so it never discloses identifiers unless the caller proves
 * it holds the secret — in a HEADER, never a query parameter.
 */
export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const deep = url.searchParams.get("deep") === "1";

  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  const secret = process.env.MCP_AUTH_SECRET ?? "";
  const unlocked = Boolean(bearer && secret.length >= 32 && constantTimeEqual(bearer, secret));

  const report = await runAllChecks({ deep });

  const checks: Record<string, unknown> = {};
  for (const c of report.checks) {
    checks[c.id] = {
      ok: c.level === "ok" ? true : c.level === "info" ? null : false,
      level: c.level,
      detail: unlocked && c.secretDetail ? `${c.detail} · ${c.secretDetail}` : c.detail,
      fix: c.fix,
    };
  }

  return Response.json(
    { status: report.status, version: report.version, tools: report.tools, checks },
    {
      status: report.status === "broken" ? 503 : 200,
      headers: { "Cache-Control": "no-store" },
    },
  );
}
