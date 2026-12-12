import { z } from "zod";
import { describe, expect, it } from "vitest";
import { ALL_TOOLS, SERVER_INSTRUCTIONS, registerAllTools } from "@/lib/mcp/register";
import { estimateTokens } from "@/lib/mcp/budget";

/**
 * The tool count is a budget, not a target.
 *
 * The official GitHub MCP ships 80+ tools; its tool list alone costs more tokens
 * than most tasks. Keeping this small IS the product, so it is asserted rather
 * than merely documented.
 */
const BUDGET_TOKENS = 3_000;

function serialiseToolSchema(tool: (typeof ALL_TOOLS)[number]): string {
  const { title, description, inputSchema } = tool.config as {
    title: string; description: string; inputSchema: z.ZodType;
  };
  const json = z.toJSONSchema(inputSchema, { io: "input" });
  return JSON.stringify({ name: tool.name, title, description, inputSchema: json });
}

describe("tool schema token budget", () => {
  const perTool = ALL_TOOLS.map((t) => ({ name: t.name, tokens: estimateTokens(serialiseToolSchema(t)) }));
  const total = perTool.reduce((sum, t) => sum + t.tokens, 0);

  it(`keeps the whole tool list under ${BUDGET_TOKENS} tokens`, () => {
    const table = perTool
      .sort((a, b) => b.tokens - a.tokens)
      .map((t) => `  ${t.name.padEnd(26)} ${t.tokens}`)
      .join("\n");
    expect(total, `Tool schema budget exceeded.\n${table}\n  ${"TOTAL".padEnd(26)} ${total}`)
      .toBeLessThan(BUDGET_TOKENS);
  });

  it("no single tool dominates the budget", () => {
    for (const t of perTool) {
      expect(t.tokens, `${t.name} is ${t.tokens} tokens`).toBeLessThan(700);
    }
  });

  it("the server instructions stay compact", () => {
    expect(estimateTokens(SERVER_INSTRUCTIONS)).toBeLessThan(500);
  });
});

describe("tool surface", () => {
  it("exposes exactly the 12 documented tools", () => {
    expect(ALL_TOOLS.map((t) => t.name).sort()).toEqual([
      "commit_multiple_files",
      "create_branch",
      "create_or_merge_pr",
      "generate_migration_file",
      "get_build_logs",
      "get_preview_deployment",
      "get_setup_status",
      "inspect_db_schema",
      "read_files_batch",
      "scan_repo_structure",
      "search_code",
      "test_sql_query",
    ]);
  });

  it("every tool has a title, a description and a zod object schema", () => {
    for (const t of ALL_TOOLS) {
      const cfg = t.config as { title?: string; description?: string; inputSchema?: unknown };
      expect(cfg.title, t.name).toBeTruthy();
      expect(cfg.description, t.name).toBeTruthy();
      expect(cfg.description!.length, `${t.name} description is too long`).toBeLessThan(400);
      // mcp-handler 2.x requires a FULL Standard Schema, not a raw zod shape.
      expect(cfg.inputSchema, t.name).toBeInstanceOf(z.ZodObject);
    }
  });

  it("no tool accepts a repository, owner or arbitrary URL", () => {
    // GITHUB_REPO is env-only: even with the bearer token, this server cannot be
    // pointed at a different repository, and no tool can be used as an SSRF proxy.
    for (const t of ALL_TOOLS) {
      const shape = Object.keys(
        ((t.config as { inputSchema: z.ZodObject }).inputSchema).shape,
      );
      for (const key of ["owner", "repo", "repository", "url", "endpoint", "host"]) {
        expect(shape, `${t.name} must not accept "${key}"`).not.toContain(key);
      }
    }
  });

  it("the AI-identity arguments exist where the convention needs them", () => {
    const withAiName = ALL_TOOLS.filter((t) =>
      Object.keys(((t.config as { inputSchema: z.ZodObject }).inputSchema).shape).includes("ai_name"),
    ).map((t) => t.name);
    expect(withAiName).toContain("create_branch");
    expect(withAiName).toContain("generate_migration_file");
    expect(withAiName).toContain("commit_multiple_files");
  });

  it("the instructions teach the ai/ workspace convention", () => {
    expect(SERVER_INSTRUCTIONS).toContain("ai/<your_name>/handoff.md");
    expect(SERVER_INSTRUCTIONS).toContain("rewrite it IN PLACE");
    expect(SERVER_INSTRUCTIONS).toContain(".env.example");
    expect(SERVER_INSTRUCTIONS).toContain("protected branches");
  });
});

describe("registration", () => {
  it("registers all 12 tools on the server", () => {
    const registered: string[] = [];
    registerAllTools({
      registerTool: ((name: string) => {
        registered.push(name);
        return {} as never;
      }) as never,
    } as never);
    expect(registered.sort()).toEqual(ALL_TOOLS.map((t) => t.name).sort());
  });

  it("converts a thrown handler error into a returned isError result", async () => {
    const handlers = new Map<string, (a: unknown, c: unknown) => Promise<unknown>>();
    registerAllTools({
      registerTool: ((name: string, _cfg: unknown, cb: never) => {
        handlers.set(name, cb as unknown as (a: unknown, c: unknown) => Promise<unknown>);
        return {} as never;
      }) as never,
    } as never);

    // No GITHUB_TOKEN configured -> the tool must RETURN an error, never throw.
    delete process.env.GITHUB_TOKEN;
    const handler = handlers.get("scan_repo_structure")!;
    const result = (await handler({}, {})) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    const body = JSON.parse(result.content[0]!.text) as { error: string; fix?: string };
    expect(body.error).toBe("NOT_CONFIGURED");
    expect(body.fix).toBeTruthy();
  });
});
