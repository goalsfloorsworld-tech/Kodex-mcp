import { env } from "@/lib/config/env";
import {
  MIN_DASHBOARD_PASSWORD_LEN,
  MIN_MCP_AUTH_SECRET_LEN,
  getActiveToolNames,
  resolveRuntimeConfig,
} from "@/lib/config/runtime";
import { discoverSchema } from "@/lib/db/bootstrap";
import { productionSuspicion, resolveMode } from "@/lib/db/mode";
import { buildSandbox } from "@/lib/db/pglite";
import { stagingPing } from "@/lib/db/staging";
import { type PushableRepo, ghClient, listPushableRepos, parseRepoRef } from "@/lib/github/client";
import { fingerprint } from "@/lib/guards/redact";
import { type VercelProjectMatch, getVercelRepoProjectMap, vercelFetch } from "@/lib/vercel/client";

export type Level = "ok" | "warn" | "error" | "info";

export type Check = {
  id: string;
  section: "config" | "database" | "security";
  label: string;
  level: Level;
  detail?: string;
  /** Only rendered when the dashboard is unlocked (or authorized via Bearer MCP_AUTH_SECRET). */
  secretDetail?: string;
  fix?: string;
  docUrl?: string;
};

export type ConnectedRepoSummary = {
  full_name: string;
  default_branch: string;
  private: boolean;
  vercel_project_id?: string;
  vercel_project_name?: string;
};

export type CheckReport = {
  status: "healthy" | "degraded" | "broken";
  version: string;
  checks: Check[];
  tools: number;
  repos?: ConnectedRepoSummary[];
  totalRepos?: number;
};

const TIMEOUT_MS = 6_000;

function withTimeout<T>(p: Promise<T>, ms = TIMEOUT_MS): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms)),
  ]);
}

export async function runAllChecks(opts: { deep?: boolean } = {}): Promise<CheckReport> {
  const checks: Check[] = [];
  const deep = opts.deep !== false;
  const config = resolveRuntimeConfig();
  const activeTools = getActiveToolNames(config);

  /* ── 1. Dashboard & MCP auth secrets (strictly separate, ENV-only) ────── */
  const dashPw = config.dashboardPassword;
  if (!dashPw) {
    checks.push({
      id: "dashboard_password", section: "config", label: "Dashboard password", level: "error",
      detail: "not set — / remains locked until configured",
      fix: `Set DASHBOARD_PASSWORD (at least ${MIN_DASHBOARD_PASSWORD_LEN} characters) in Vercel → Settings → Environment Variables, then redeploy.`,
    });
  } else if (dashPw.length < MIN_DASHBOARD_PASSWORD_LEN) {
    checks.push({
      id: "dashboard_password", section: "config", label: "Dashboard password", level: "error",
      detail: `only ${dashPw.length} characters — minimum ${MIN_DASHBOARD_PASSWORD_LEN} required`,
      fix: `Update DASHBOARD_PASSWORD to at least ${MIN_DASHBOARD_PASSWORD_LEN} characters in Vercel Environment Variables.`,
    });
  } else {
    checks.push({
      id: "dashboard_password", section: "config", label: "Dashboard password", level: "ok",
      detail: `set · sha256:${fingerprint(dashPw)} · ${dashPw.length} chars (ENV-only)`,
    });
  }

  const secret = config.mcpAuthSecret;
  if (!secret) {
    checks.push({
      id: "auth_secret", section: "config", label: "MCP auth secret", level: "error",
      detail: "not set — /api/mcp returns 503 to every request",
      fix: "Generate one with `openssl rand -hex 32`, add it as MCP_AUTH_SECRET in Vercel → Settings → Environment Variables, then redeploy.",
    });
  } else if (secret.length < MIN_MCP_AUTH_SECRET_LEN) {
    checks.push({
      id: "auth_secret", section: "config", label: "MCP auth secret", level: "error",
      detail: `only ${secret.length} characters — treated as unset (minimum ${MIN_MCP_AUTH_SECRET_LEN})`,
      fix: "Use at least 32 characters: `openssl rand -hex 32`.",
    });
  } else {
    checks.push({
      id: "auth_secret", section: "config", label: "MCP auth secret", level: "ok",
      detail: `set · sha256:${fingerprint(secret)} · ${secret.length} chars (ENV-only)`,
    });
  }

  /* ── 2. GitHub (multi-repo capable, independent integration) ──────────── */
  let pushableRepos: PushableRepo[] = [];
  if (!config.githubToken) {
    checks.push({
      id: "github_token",
      section: "config",
      label: "GitHub integration",
      level: config.capabilities.stagingDbConfigured ? "info" : "error",
      detail: config.capabilities.stagingDbConfigured
        ? "not connected — GitHub tools are hidden from tools/list; DB sandbox still works"
        : "not connected — set GITHUB_TOKEN to enable GitHub tools",
      fix: "Create a GitHub PAT with repository Contents: read & write, Metadata: read, Pull requests: read & write, and set GITHUB_TOKEN.",
      docUrl: "https://github.com/settings/personal-access-tokens",
    });
  } else {
    const classic = config.githubToken.startsWith("ghp_");
    checks.push({
      id: "github_token_type", section: "security", label: "GitHub token type", level: classic ? "warn" : "ok",
      detail: classic
        ? "classic token — can access all repositories on the account"
        : "fine-grained PAT",
      fix: classic
        ? "A fine-grained PAT scoped to selected repositories (or repos you work on) is recommended over classic tokens."
        : undefined,
    });

    if (deep) {
      try {
        const gh = ghClient();
        const user = await withTimeout(gh.rest.users.getAuthenticated());
        const exp = user.headers["github-authentication-token-expiration"] as string | undefined;
        let expiryNote = "";
        let level: Level = "ok";
        if (exp) {
          const days = Math.round((new Date(exp).getTime() - Date.now()) / 86_400_000);
          expiryNote = ` · expires in ${days}d`;
          if (days <= 0) level = "error";
          else if (days <= 14) level = "warn";
        }
        checks.push({
          id: "github_token", section: "config", label: "GitHub token", level,
          detail: `valid${expiryNote}`,
          secretDetail: `authenticated as ${user.data.login}`,
          fix: level !== "ok" ? "Rotate the token: GitHub → Settings → Developer settings → Personal access tokens." : undefined,
        });

        try {
          pushableRepos = await withTimeout(listPushableRepos(gh), 8_000);
          checks.push({
            id: "github_repos",
            section: "config",
            label: "Accessible repositories",
            level: pushableRepos.length > 0 ? "ok" : "warn",
            detail: pushableRepos.length > 0
              ? `multi-repo · ${pushableRepos.length} pushable repo${pushableRepos.length === 1 ? "" : "s"}`
              : "0 pushable repositories found",
            secretDetail: config.githubRepo ? `default fallback: ${config.githubRepo}` : undefined,
            fix: pushableRepos.length > 0
              ? undefined
              : "Grant repository Contents (read & write) access to this token, or create a repo via create_repo.",
          });
        } catch (e) {
          checks.push({
            id: "github_repos", section: "config", label: "Accessible repositories", level: "warn",
            detail: `could not list (${e instanceof Error ? e.message.slice(0, 80) : "error"})`,
          });
        }
      } catch (e) {
        checks.push({
          id: "github_token", section: "config", label: "GitHub token", level: "error",
          detail: `rejected (${e instanceof Error ? e.message.slice(0, 80) : "error"})`,
          fix: "The token is invalid or expired. Create a new GitHub PAT.",
        });
      }
    } else {
      checks.push({ id: "github_token", section: "config", label: "GitHub token", level: "ok", detail: "set (multi-repo)" });
    }
  }

  /* ── 3. Vercel (auto-matching by repo, independent optional integration) ─ */
  let vercelMap: Map<string, VercelProjectMatch> | null = null;
  if (!config.vercelToken) {
    checks.push({
      id: "vercel_token", section: "config", label: "Vercel integration", level: "info",
      detail: "not connected — preview tools are hidden from tools/list; GitHub and database tools still work",
      fix: "Optional. Add KODEX_VERCEL_TOKEN to auto-match Vercel preview deployments across your repositories.",
    });
  } else if (deep) {
    try {
      const user = await withTimeout(vercelFetch<{ user?: { username?: string } }>("/v2/user"));
      checks.push({
        id: "vercel_token", section: "config", label: "Vercel token", level: "ok",
        detail: "valid", secretDetail: user.user?.username ? `account: ${user.user.username}` : undefined,
      });

      try {
        vercelMap = await withTimeout(getVercelRepoProjectMap(), 8_000);
        checks.push({
          id: "vercel_projects",
          section: "config",
          label: "Vercel auto-matching",
          level: "ok",
          detail: `${vercelMap.size} GitHub-linked project${vercelMap.size === 1 ? "" : "s"} indexed`,
          secretDetail: config.vercelProjectId ? `fallback project: ${config.vercelProjectId}` : undefined,
        });
      } catch (e) {
        checks.push({
          id: "vercel_projects", section: "config", label: "Vercel auto-matching", level: "warn",
          detail: e instanceof Error ? e.message.slice(0, 120) : "could not list projects",
          fix: "Check KODEX_VERCEL_TEAM_ID if your projects belong to a Vercel team.",
        });
      }
    } catch (e) {
      checks.push({
        id: "vercel_token", section: "config", label: "Vercel token", level: "error",
        detail: e instanceof Error ? e.message.slice(0, 120) : "rejected",
        fix: "Regenerate at Vercel → Account Settings → Tokens, and set KODEX_VERCEL_TEAM_ID if the project belongs to a team.",
      });
    }
  } else {
    checks.push({ id: "vercel_token", section: "config", label: "Vercel token", level: "ok", detail: "set (auto-match)" });
  }

  const connectedRepos: ConnectedRepoSummary[] | undefined = config.githubToken
    ? pushableRepos.map((r) => {
        const match = vercelMap?.get(r.full_name.toLowerCase());
        return {
          full_name: r.full_name,
          default_branch: r.default_branch,
          private: r.private,
          ...(match ? { vercel_project_id: match.id, vercel_project_name: match.name } : {}),
        };
      })
    : undefined;

  /* ── 4. Database sandbox ──────────────────────────────────────────────── */
  const mode = resolveMode();
  checks.push({
    id: "db_mode", section: "database", label: "Mode", level: "ok",
    detail: mode === "embedded_pglite" ? "Embedded PGlite (zero-config)" : "Staging Postgres",
  });

  if (deep && config.capabilities.githubConnected) {
    const singleOrFallback = config.githubRepo
      ? parseRepoRef(config.githubRepo)
      : pushableRepos.length === 1 && pushableRepos[0]
        ? parseRepoRef(pushableRepos[0].full_name)
        : null;

    if (singleOrFallback) {
      try {
        const discovered = await withTimeout(discoverSchema(ghClient(), "HEAD", singleOrFallback), 10_000);
        checks.push({
          id: "schema_source", section: "database", label: "Schema source",
          level: discovered.files.length ? "ok" : "warn",
          detail: discovered.files.length
            ? `${discovered.kind} · ${discovered.files.length} file${discovered.files.length === 1 ? "" : "s"}${discovered.fidelity === "approximate" ? " (approximate)" : ""}`
            : `none detected in ${singleOrFallback.fullName} — the sandbox starts empty`,
          fix: discovered.files.length ? undefined : "Set SCHEMA_SOURCE if your schema lives somewhere unusual.",
        });
      } catch {
        checks.push({
          id: "schema_source", section: "database", label: "Schema source", level: "warn",
          detail: `could not read ${singleOrFallback.fullName}`,
        });
      }
    } else {
      checks.push({
        id: "schema_source", section: "database", label: "Schema source", level: "info",
        detail: "multi-repo mode — schema is auto-detected per repo when inspect_db_schema runs",
      });
    }
  } else if (!config.capabilities.githubConnected) {
    checks.push({
      id: "schema_source", section: "database", label: "Schema source", level: "info",
      detail: config.capabilities.dbToolsAvailable
        ? "GitHub not connected — DB sessions run in-memory / staging without GitHub ledger persistence"
        : "DB sandbox tools hidden until GITHUB_TOKEN or STAGING_DB_URL is configured",
    });
  }

  if (deep) {
    const started = Date.now();
    try {
      const db = await withTimeout(
        buildSandbox({ key: `selftest:${started}`, baselineSql: "", replay: [] }),
        20_000,
      );
      const res = await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'",
      );
      const ms = Date.now() - started;
      checks.push({
        id: "sandbox_selftest", section: "database", label: "Sandbox self-test",
        level: ms > 3000 ? "warn" : "ok",
        detail: `boots in ${ms} ms · ${res.rows[0]?.n ?? 0} public tables`,
      });
    } catch (e) {
      checks.push({
        id: "sandbox_selftest", section: "database", label: "Sandbox self-test", level: "error",
        detail: e instanceof Error ? e.message.slice(0, 160) : "failed",
        fix: "PGlite failed to start. On Vercel this usually means the WASM was not traced into the function bundle — check `outputFileTracingIncludes` in next.config.ts.",
      });
    }
  }

  if (env.STAGING_DB_URL) {
    const suspicion = productionSuspicion(env.STAGING_DB_URL);
    if (suspicion && !env.STAGING_DB_ACKNOWLEDGED) {
      checks.push({
        id: "staging_db", section: "database", label: "Staging database", level: "error",
        detail: `refused: ${suspicion}`,
        fix: "Point STAGING_DB_URL at a THROWAWAY database. If it really is disposable, set STAGING_DB_ACKNOWLEDGED=true.",
      });
    } else if (deep) {
      try {
        const ping = await withTimeout(stagingPing(), 8_000);
        checks.push({
          id: "staging_db", section: "database", label: "Staging database", level: "ok",
          detail: ping.version.split(" ").slice(0, 2).join(" "),
          secretDetail: `database: ${ping.database}`,
        });
      } catch (e) {
        checks.push({
          id: "staging_db", section: "database", label: "Staging database", level: "error",
          detail: e instanceof Error ? e.message.slice(0, 140) : "connection failed",
          fix: "Use the transaction-pooler connection string (port 6543) and check the password.",
        });
      }
    } else {
      checks.push({ id: "staging_db", section: "database", label: "Staging database", level: "ok", detail: "configured" });
    }
  } else {
    checks.push({
      id: "staging_db", section: "database", label: "Staging database", level: "info",
      detail: "not configured",
      fix: "Optional. A second, throwaway Supabase/Neon project makes your preview URLs work with real test data.",
    });
  }

  /* ── 5. Security posture ──────────────────────────────────────────────── */
  checks.push({
    id: "merge_policy", section: "security", label: "PR merge gate",
    level: env.ALLOW_MERGE ? "warn" : "ok",
    detail: env.ALLOW_MERGE ? "1-click /merge approval enabled (ALLOW_MERGE=true)" : "disabled — merge directly on GitHub",
    fix: env.ALLOW_MERGE ? "merge_pr verifies CI & preview gates and issues a 10m /merge link requiring DASHBOARD_PASSWORD. Set ALLOW_MERGE=false to hide merge_pr." : undefined,
  });
  checks.push({
    id: "secret_blocking", section: "security", label: "Secret path blocking", level: "ok",
    detail: ".env*, *.pem, *.key, id_rsa, credentials — blocked (.env.example is readable)",
  });

  const hasError = checks.some((c) => c.level === "error");
  const broken = checks.some(
    (c) =>
      c.level === "error" &&
      (c.id === "auth_secret" || (!config.capabilities.dbToolsAvailable && c.id === "github_token")),
  );
  const hasWarn = checks.some((c) => c.level === "warn");

  return {
    status: broken ? "broken" : hasError || hasWarn ? "degraded" : "healthy",
    version: "1.0.0",
    checks,
    tools: activeTools.length,
    ...(connectedRepos !== undefined ? { repos: connectedRepos, totalRepos: connectedRepos.length } : {}),
  };
}
