import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { resolveRuntimeConfig } from "@/lib/config/runtime";
import { estimateTokens } from "@/lib/mcp/budget";
import {
  ALL_TOOLS,
  SERVER_INSTRUCTIONS,
  buildServerInstructions,
  estimateToolsTokens,
  getActiveTools,
  registerAllTools,
  registerTools,
} from "@/lib/mcp/register";

/**
 * The tool count is a budget, not a target.
 *
 * The official GitHub MCP ships 80+ tools; its tool list alone costs more tokens
 * than most tasks. Keeping this small IS the product, so it is asserted rather
 * than merely documented.
 */
const BUDGET_TOKENS = 4_500;

function serialiseToolSchema(tool: (typeof ALL_TOOLS)[number]): string {
  const { title, description, inputSchema } = tool.config as {
    title: string; description: string; inputSchema: z.ZodType;
  };
  const json = z.toJSONSchema(inputSchema, { io: "input" });
  return JSON.stringify({ name: tool.name, title, description, inputSchema: json });
}

afterEach(() => {
  for (const k of ["GITHUB_TOKEN", "GITHUB_REPO", "KODEX_VERCEL_TOKEN", "KODEX_VERCEL_PROJECT_ID", "STAGING_DB_URL", "ALLOW_MERGE"]) {
    delete process.env[k];
  }
});

describe("tool schema token budget", () => {
  const perTool = ALL_TOOLS.map((t) => ({ name: t.name, tokens: estimateTokens(serialiseToolSchema(t)) }));
  const total = perTool.reduce((sum, t) => sum + t.tokens, 0);

  it(`keeps the whole 19-tool list under ${BUDGET_TOKENS} tokens`, () => {
    const table = perTool
      .sort((a, b) => b.tokens - a.tokens)
      .map((t) => `  ${t.name.padEnd(26)} ${t.tokens}`)
      .join("\n");
    expect(total, `Tool schema budget exceeded.\n${table}\n  ${"TOTAL".padEnd(26)} ${total}`)
      .toBeLessThan(BUDGET_TOKENS);
    expect(estimateToolsTokens(ALL_TOOLS)).toBe(total);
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
  it("exposes exactly the 19 documented tools in ALL_TOOLS", () => {
    expect(ALL_TOOLS.map((t) => t.name).sort()).toEqual([
      "commit_multiple_files",
      "create_branch",
      "create_or_merge_pr",
      "create_repo",
      "generate_migration_file",
      "get_build_logs",
      "get_ci_checks",
      "get_preview_deployment",
      "get_runtime_logs",
      "get_setup_status",
      "inspect_db_schema",
      "inspect_preview_url",
      "list_repos",
      "merge_pr",
      "read_ai_handoffs",
      "read_files_batch",
      "scan_repo_structure",
      "search_code",
      "test_sql_query",
    ]);
  });

  it("annotates merge_pr as destructive and create_or_merge_pr as non-destructive", () => {
    const mergeTool = ALL_TOOLS.find((t) => t.name === "merge_pr");
    const prTool = ALL_TOOLS.find((t) => t.name === "create_or_merge_pr");
    expect((mergeTool?.config as { annotations?: { destructiveHint?: boolean } }).annotations?.destructiveHint).toBe(true);
    expect((prTool?.config as { annotations?: { destructiveHint?: boolean } }).annotations?.destructiveHint).toBe(false);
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

  it("no tool accepts an arbitrary owner, repository, or URL", () => {
    // Only validated `repo` ('owner/name') is accepted; never an arbitrary URL or SSRF target.
    for (const t of ALL_TOOLS) {
      const shape = Object.keys(
        ((t.config as { inputSchema: z.ZodObject }).inputSchema).shape,
      );
      for (const key of ["owner", "repository", "url", "endpoint", "host"]) {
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

  it("the instructions teach multi-repo discovery, patch mode, and the ai/ workspace convention", () => {
    expect(SERVER_INSTRUCTIONS).toContain("list_repos");
    expect(SERVER_INSTRUCTIONS).toContain("create_repo");
    expect(SERVER_INSTRUCTIONS).toContain("operation:'patch'");
    expect(SERVER_INSTRUCTIONS).toContain("read_ai_handoffs");
    expect(SERVER_INSTRUCTIONS).toContain("ai/<your_name>/handoff.md");
    expect(SERVER_INSTRUCTIONS).toContain(".env.example");
    expect(SERVER_INSTRUCTIONS).toContain("protected branches");
  });
});

describe("dynamic tool exposure (tools/list)", () => {
  it("unconfigured -> exposes only get_setup_status (1 tool)", () => {
    const cfg = resolveRuntimeConfig();
    expect(getActiveTools(cfg).map((t) => t.name)).toEqual(["get_setup_status"]);
    const instructions = buildServerInstructions(cfg);
    expect(instructions).not.toContain("get_preview_deployment");
    expect(instructions).not.toContain("get_build_logs");
  });

  it("GitHub only -> exposes 14 tools (10 GitHub + 3 DB + 1 status), hides Vercel", () => {
    process.env.GITHUB_TOKEN = "github_pat_exampletoken";
    const cfg = resolveRuntimeConfig();
    const names = getActiveTools(cfg).map((t) => t.name).sort();
    expect(names).toHaveLength(14);
    expect(names).toEqual([
      "commit_multiple_files",
      "create_branch",
      "create_or_merge_pr",
      "create_repo",
      "generate_migration_file",
      "get_ci_checks",
      "get_setup_status",
      "inspect_db_schema",
      "list_repos",
      "read_ai_handoffs",
      "read_files_batch",
      "scan_repo_structure",
      "search_code",
      "test_sql_query",
    ]);
    expect(names).not.toContain("get_preview_deployment");
    expect(names).not.toContain("get_build_logs");
    expect(names).not.toContain("inspect_preview_url");
    expect(names).not.toContain("get_runtime_logs");

    const instructions = buildServerInstructions(cfg);
    expect(instructions).toContain("get_ci_checks");
    expect(instructions).not.toContain("get_preview_deployment");
    expect(instructions).not.toContain("get_build_logs");
    expect(instructions).not.toContain("inspect_preview_url");
    expect(instructions).not.toContain("get_runtime_logs");
  });

  it("STAGING_DB_URL only -> exposes DB sandbox + get_setup_status (4 tools) without GitHub", () => {
    process.env.STAGING_DB_URL = "postgres://user:pass@localhost:5432/sandbox";
    const cfg = resolveRuntimeConfig();
    expect(getActiveTools(cfg).map((t) => t.name).sort()).toEqual([
      "generate_migration_file",
      "get_setup_status",
      "inspect_db_schema",
      "test_sql_query",
    ]);
  });

  it("GitHub + Vercel -> exposes 18 tools by default and 19 tools when ALLOW_MERGE=true", () => {
    process.env.GITHUB_TOKEN = "github_pat_exampletoken";
    process.env.KODEX_VERCEL_TOKEN = "vercel_token_example";
    const cfgDefault = resolveRuntimeConfig();
    expect(getActiveTools(cfgDefault)).toHaveLength(18);
    expect(getActiveTools(cfgDefault).map((t) => t.name)).not.toContain("merge_pr");

    process.env.ALLOW_MERGE = "true";
    const cfgMerge = resolveRuntimeConfig();
    expect(getActiveTools(cfgMerge)).toHaveLength(19);
    const instructions = buildServerInstructions(cfgMerge);
    expect(instructions).toContain("get_preview_deployment");
    expect(instructions).toContain("get_build_logs");
    expect(instructions).toContain("inspect_preview_url");
    expect(instructions).toContain("get_ci_checks");
    expect(instructions).toContain("get_runtime_logs");
    expect(instructions).toContain("merge_pr");

    const registered: string[] = [];
    registerTools(
      {
        registerTool: ((name: string) => {
          registered.push(name);
          return {} as never;
        }) as never,
      } as never,
      cfgMerge,
    );
    expect(registered).toHaveLength(19);
  });
});

describe("registration", () => {
  it("registers all 19 tools on the server when registerAllTools is called", () => {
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
