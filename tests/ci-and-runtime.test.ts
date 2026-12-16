import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCiChecks } from "@/lib/github/checks";
import type { GH } from "@/lib/github/client";
import { ToolError } from "@/lib/mcp/errors";
import { inspectPreviewUrl, validatePreviewHostname, validatePreviewRoutes } from "@/lib/vercel/preview-inspect";
import { getRuntimeLogs } from "@/lib/vercel/runtime-logs";

const ORIGINAL_FETCH = globalThis.fetch;

beforeEach(() => {
  process.env.GITHUB_TOKEN = "ghp_secret_ci_test_token_1234567890";
  process.env.KODEX_VERCEL_TOKEN = "vrc_secret_vercel_token_1234567890";
  process.env.KODEX_VERCEL_PROJECT_ID = "prj_test_123";
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  vi.restoreAllMocks();
  for (const k of [
    "GITHUB_TOKEN",
    "GITHUB_REPO",
    "KODEX_VERCEL_TOKEN",
    "KODEX_VERCEL_PROJECT_ID",
    "KODEX_VERCEL_TEAM_ID",
    "KODEX_VERCEL_PROTECTION_BYPASS",
  ]) {
    delete process.env[k];
  }
});

describe("get_ci_checks", () => {
  it("extracts annotations for failing check runs and redacts secrets", async () => {
    const gh = {
      rest: {
        repos: {
          getCommit: vi.fn().mockResolvedValue({ data: { sha: "abc1234567890" } }),
        },
        checks: {
          listForRef: vi.fn().mockResolvedValue({
            data: {
              check_runs: [
                {
                  id: 101,
                  name: "typecheck",
                  status: "completed",
                  conclusion: "failure",
                  html_url: "https://github.com/acme/app/runs/101",
                  output: { summary: "Found 1 TypeScript error" },
                },
              ],
            },
          }),
          listAnnotations: vi.fn().mockResolvedValue({
            data: [
              {
                path: "src/index.ts",
                start_line: 12,
                end_line: 12,
                annotation_level: "failure",
                message: "Type error using ghp_secret_ci_test_token_1234567890",
              },
            ],
          }),
        },
        actions: {
          listWorkflowRunsForRepo: vi.fn().mockResolvedValue({
            data: {
              workflow_runs: [
                {
                  id: 500,
                  name: "CI",
                  status: "completed",
                  conclusion: "failure",
                  event: "pull_request",
                  html_url: "https://github.com/acme/app/actions/runs/500",
                },
              ],
            },
          }),
          listJobsForWorkflowRun: vi.fn().mockResolvedValue({
            data: {
              jobs: [
                {
                  id: 101,
                  name: "typecheck",
                  conclusion: "failure",
                  steps: [{ name: "Typecheck", conclusion: "failure" }],
                },
              ],
            },
          }),
          downloadJobLogsForWorkflowRun: vi.fn(),
        },
      },
    } as unknown as GH;

    const res = await getCiChecks(gh, { repo: "acme/app", ref: "claude/fix-types" });
    expect(res.status).toBe("failure");
    expect(res.head_sha).toBe("abc1234567890");
    const checks = res.checks as Array<{ annotations?: Array<{ message: string; path: string }> }>;
    expect(checks[0]?.annotations).toHaveLength(1);
    expect(checks[0]?.annotations?.[0]?.path).toBe("src/index.ts");
    expect(checks[0]?.annotations?.[0]?.message).not.toContain("ghp_secret_ci_test_token_1234567890");
    expect(checks[0]?.annotations?.[0]?.message).toContain("[REDACTED:GITHUB_TOKEN]");
    // Job 101 already had annotations, so single-job log download should not be needed.
    expect(gh.rest.actions.downloadJobLogsForWorkflowRun).not.toHaveBeenCalled();
  });

  it("falls back to single-job plain-text logs when annotations are empty and redacts output", async () => {
    const downloadWorkflowRunLogs = vi.fn();
    const gh = {
      rest: {
        repos: {
          getCommit: vi.fn().mockResolvedValue({ data: { sha: "deadbeef1234" } }),
        },
        checks: {
          listForRef: vi.fn().mockResolvedValue({
            data: {
              check_runs: [
                {
                  id: 202,
                  name: "vitest",
                  status: "completed",
                  conclusion: "failure",
                  html_url: "https://github.com/acme/app/runs/202",
                  output: { summary: "" },
                },
              ],
            },
          }),
          listAnnotations: vi.fn().mockResolvedValue({ data: [] }),
        },
        actions: {
          listWorkflowRunsForRepo: vi.fn().mockResolvedValue({
            data: {
              workflow_runs: [
                {
                  id: 900,
                  name: "CI",
                  status: "completed",
                  conclusion: "failure",
                  event: "push",
                  html_url: "https://github.com/acme/app/actions/runs/900",
                },
              ],
            },
          }),
          listJobsForWorkflowRun: vi.fn().mockResolvedValue({
            data: {
              jobs: [
                {
                  id: 202,
                  name: "vitest",
                  conclusion: "failure",
                  steps: [{ name: "Test", conclusion: "failure" }],
                },
              ],
            },
          }),
          downloadJobLogsForWorkflowRun: vi.fn().mockResolvedValue({
            data: [
              "2026-01-01T00:00:01.000Z \x1b[32mPASS\x1b[0m tests/ok.test.ts",
              "2026-01-01T00:00:02.000Z \x1b[31mFAIL\x1b[0m tests/fail.test.ts > expected 200 to be 500",
              "2026-01-01T00:00:03.000Z Error: token ghp_secret_ci_test_token_1234567890 failed auth",
            ].join("\n"),
          }),
          downloadWorkflowRunLogs,
        },
      },
    } as unknown as GH;

    const res = await getCiChecks(gh, { repo: "acme/app", ref: "claude/feat" });
    expect(downloadWorkflowRunLogs).not.toHaveBeenCalled();
    const jobLogs = res.job_logs as Array<{ job_id: number; log_lines: string[] }>;
    expect(jobLogs).toHaveLength(1);
    expect(jobLogs[0]?.job_id).toBe(202);
    const joined = jobLogs[0]?.log_lines.join("\n") ?? "";
    expect(joined).toContain("tests/fail.test.ts");
    expect(joined).not.toContain("\x1b[");
    expect(joined).not.toContain("ghp_secret_ci_test_token_1234567890");
    expect(joined).toContain("[REDACTED:GITHUB_TOKEN]");
  });

  it("degrades gracefully with permission_missing when PAT lacks Checks/Actions Read (403)", async () => {
    const err403 = Object.assign(new Error("Resource not accessible by personal access token"), { status: 403 });
    const gh = {
      rest: {
        repos: {
          getCommit: vi.fn().mockResolvedValue({ data: { sha: "0123456789abcdef" } }),
        },
        checks: {
          listForRef: vi.fn().mockRejectedValue(err403),
        },
        actions: {
          listWorkflowRunsForRepo: vi.fn().mockRejectedValue(err403),
        },
      },
    } as unknown as GH;

    const res = await getCiChecks(gh, { repo: "acme/app", ref: "main" });
    expect(res.status).toBe("permission_missing");
    expect(res.checks).toEqual([]);
    expect((res.warnings as string[])[0]).toContain("Checks: Read");
  });
});

describe("inspect_preview_url", () => {
  it("rejects SSRF hostnames and invalid routes", () => {
    for (const badHost of [
      "",
      "localhost",
      "api.localhost",
      "127.0.0.1",
      "169.254.169.254",
      "10.0.0.1",
      "user:pass@app.vercel.app",
      "app.vercel.app:8080",
      "app.vercel.app/admin",
      "https://app.vercel.app",
      "[::1]",
    ]) {
      expect(() => validatePreviewHostname(badHost), badHost).toThrow(ToolError);
    }
    expect(validatePreviewHostname("my-app-git-feat.vercel.app")).toBe("my-app-git-feat.vercel.app");

    for (const badRoute of ["api/health", "//evil.com", "/\\evil.com", "https://evil.com/", "/\r\nHost: evil"]) {
      expect(() => validatePreviewRoutes([badRoute], "my-app.vercel.app"), badRoute).toThrow(ToolError);
    }
  });

  it("rejects deployment belonging to a different Vercel projectId", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "dpl_other",
          projectId: "prj_DIFFERENT_999",
          url: "other-project.vercel.app",
          readyState: "READY",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof fetch;

    await expect(
      inspectPreviewUrl({ deployment_id: "dpl_other", routes: ["/"] }),
    ).rejects.toThrow(/SSRF protection/i);
  });

  it("uses redirect:manual, sends bypass header safely, and detects __next_error__ / FUNCTION_INVOCATION_FAILED", async () => {
    process.env.KODEX_VERCEL_PROTECTION_BYPASS = "bypass_secret_token_xyz";
    const calls: Array<{ url: string; init?: RequestInit }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.includes("api.vercel.com/v13/deployments/dpl_ok")) {
        return new Response(
          JSON.stringify({
            id: "dpl_ok",
            projectId: "prj_test_123",
            url: "preview-abc.vercel.app",
            readyState: "READY",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://preview-abc.vercel.app/") {
        return new Response("<html><body><h1>Welcome</h1></body></html>", { status: 200 });
      }
      if (url === "https://preview-abc.vercel.app/broken") {
        return new Response(
          "<html><body><template id=\"__next_error__\"></template>Digest: 12345</body></html>",
          { status: 200 },
        );
      }
      if (url === "https://preview-abc.vercel.app/crash") {
        return new Response("500: FUNCTION_INVOCATION_FAILED", { status: 500 });
      }
      if (url === "https://preview-abc.vercel.app/redir") {
        return new Response(null, { status: 307, headers: { location: "/login" } });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const res = await inspectPreviewUrl({
      deployment_id: "dpl_ok",
      routes: ["/", "/broken", "/crash", "/redir"],
    });

    expect(res.all_ok).toBe(false);
    expect(res.preview_url).toBe("https://preview-abc.vercel.app");

    const previewCalls = calls.filter((c) => c.url.startsWith("https://preview-abc.vercel.app"));
    expect(previewCalls).toHaveLength(4);
    for (const c of previewCalls) {
      expect(c.init?.redirect).toBe("manual");
      expect((c.init?.headers as Record<string, string>)["x-vercel-protection-bypass"]).toBe("bypass_secret_token_xyz");
    }

    const vercelApiCall = calls.find((c) => c.url.includes("api.vercel.com"));
    expect((vercelApiCall?.init?.headers as Record<string, string>)["x-vercel-protection-bypass"]).toBeUndefined();

    // Never echo the bypass secret in the tool response.
    expect(JSON.stringify(res)).not.toContain("bypass_secret_token_xyz");

    const results = res.results as Array<{ route: string; status: number; ok: boolean; error_detected?: string; redirect_to?: string }>;
    expect(results[0]).toMatchObject({ route: "/", status: 200, ok: true });
    expect(results[1]).toMatchObject({ route: "/broken", status: 200, ok: false, error_detected: "__next_error__" });
    expect(results[2]).toMatchObject({ route: "/crash", status: 500, ok: false, error_detected: "FUNCTION_INVOCATION_FAILED" });
    expect(results[3]).toMatchObject({ route: "/redir", status: 307, ok: true, redirect_to: "/login" });
  });
});

describe("get_runtime_logs", () => {
  it("aborts an open-ended NDJSON stream on timeout, filters, deduplicates, and redacts secrets", async () => {
    const now = Date.now();
    const encoder = new TextEncoder();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/v13/deployments/dpl_rt")) {
        return new Response(
          JSON.stringify({ id: "dpl_rt", projectId: "prj_test_123", url: "rt.vercel.app" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // Open-ended stream that never calls controller.close() until aborted.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const lines = [
            JSON.stringify({ timestampInMs: now - 1_000, level: "info", message: "GET /api/ok 200", requestPath: "/api/ok", responseStatusCode: 200 }),
            JSON.stringify({ timestampInMs: now - 2_000, level: "error", message: "DB crash using vrc_secret_vercel_token_1234567890", requestPath: "/api/fail", responseStatusCode: 500 }),
            JSON.stringify({ timestampInMs: now - 500, level: "error", message: "DB crash using vrc_secret_vercel_token_1234567890", requestPath: "/api/fail", responseStatusCode: 500 }),
            JSON.stringify({ timestampInMs: now - 120 * 60_000, level: "error", message: "Too old error", requestPath: "/api/fail", responseStatusCode: 500 }),
            '{"partial_chunk":', // Simulate trailing partial JSON on abort
          ].join("\n");
          controller.enqueue(encoder.encode(lines));
          init?.signal?.addEventListener("abort", () => {
            try { controller.close(); } catch { /* noop */ }
          });
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/stream+json" },
      });
    }) as unknown as typeof fetch;

    const started = Date.now();
    const res = await getRuntimeLogs({
      deployment_id: "dpl_rt",
      level: "error",
      since_minutes: 15,
      path_filter: "/api/fail",
      capture_ms: 150,
    });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(1_500);
    expect(res.stream_timed_out).toBe(true);
    expect(res.plan_note).toContain("Hobby");
    const entries = res.entries as Array<{ count: number; message: string; path?: string; status_code?: number }>;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.count).toBe(2);
    expect(entries[0]?.path).toBe("/api/fail");
    expect(entries[0]?.status_code).toBe(500);
    expect(entries[0]?.message).not.toContain("vrc_secret_vercel_token_1234567890");
    expect(entries[0]?.message).toContain("[REDACTED:KODEX_VERCEL_TOKEN]");
  });

  it("supports level='all' without path_filter", async () => {
    const now = Date.now();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/v13/deployments/dpl_all")) {
        return new Response(
          JSON.stringify({ id: "dpl_all", projectId: "prj_test_123", url: "all.vercel.app" }),
          { status: 200 },
        );
      }
      const ndjson = [
        JSON.stringify({ timestampInMs: now - 1000, level: "info", message: "Booted edge worker", requestPath: "/health" }),
        JSON.stringify({ timestampInMs: now - 500, level: "error", message: "Boom", requestPath: "/api/boom", responseStatusCode: 500 }),
      ].join("\n") + "\n";
      return new Response(ndjson, { status: 200, headers: { "content-type": "application/stream+json" } });
    }) as unknown as typeof fetch;

    const res = await getRuntimeLogs({
      deployment_id: "dpl_all",
      level: "all",
      capture_ms: 500,
    });
    const entries = res.entries as Array<{ level: string; message: string }>;
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.level)).toEqual(["error", "info"]);
  });
});
