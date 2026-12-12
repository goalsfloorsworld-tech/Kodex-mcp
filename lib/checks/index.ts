import { env, repoParts } from "@/lib/config/env";
import { discoverSchema } from "@/lib/db/bootstrap";
import { productionSuspicion, resolveMode } from "@/lib/db/mode";
import { buildSandbox } from "@/lib/db/pglite";
import { stagingPing } from "@/lib/db/staging";
import { ghClient } from "@/lib/github/client";
import { fingerprint } from "@/lib/guards/redact";
import { vercelFetch } from "@/lib/vercel/client";

export type Level = "ok" | "warn" | "error" | "info";

export type Check = {
  id: string;
  section: "config" | "database" | "security";
  label: string;
  level: Level;
  detail?: string;
  /** Only rendered when the dashboard is unlocked. */
  secretDetail?: string;
  fix?: string;
  docUrl?: string;
};

export type CheckReport = {
  status: "healthy" | "degraded" | "broken";
  version: string;
  checks: Check[];
  tools: number;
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

  /* ── 1. auth secret ───────────────────────────────────────────────────── */
  const secret = env.MCP_AUTH_SECRET;
  if (!secret) {
    checks.push({
      id: "auth_secret", section: "config", label: "MCP auth secret", level: "error",
      detail: "not set — the MCP endpoint returns 503 to every request",
      fix: "Generate one with `openssl rand -hex 32`, add it as MCP_AUTH_SECRET in Vercel → Settings → Environment Variables, then redeploy.",
    });
  } else if (secret.length < 32) {
    checks.push({
      id: "auth_secret", section: "config", label: "MCP auth secret", level: "error",
      detail: `only ${secret.length} characters — treated as unset`,
      fix: "Use at least 32 characters: `openssl rand -hex 32`.",
    });
  } else {
    checks.push({
      id: "auth_secret", section: "config", label: "MCP auth secret", level: "ok",
      detail: `set · sha256:${fingerprint(secret)} · ${secret.length} chars`,
    });
  }

  /* ── 2-8. GitHub ──────────────────────────────────────────────────────── */
  const parts = repoParts();
  if (!env.GITHUB_TOKEN) {
    checks.push({
      id: "github_token", section: "config", label: "GitHub token", level: "error",
      detail: "not set",
      fix: "Create a fine-grained PAT scoped to ONE repository with Contents: read & write, Metadata: read, Pull requests: read & write.",
      docUrl: "https://github.com/settings/personal-access-tokens",
    });
  } else {
    const classic = env.GITHUB_TOKEN.startsWith("ghp_");
    checks.push({
      id: "github_token_type", section: "security", label: "Token type", level: classic ? "warn" : "ok",
      detail: classic ? "classic token — it can reach ALL your repositories" : "fine-grained",
      fix: classic
        ? "A fine-grained token scoped to one repository is strongly recommended. The narrowest classic scope (`repo`) grants access to every repo you can see."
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
          fix: level !== "ok" ? "Rotate the token: GitHub → Settings → Developer settings → Fine-grained tokens." : undefined,
        });
      } catch (e) {
        checks.push({
          id: "github_token", section: "config", label: "GitHub token", level: "error",
          detail: `rejected (${e instanceof Error ? e.message.slice(0, 80) : "error"})`,
          fix: "The token is invalid or expired. Create a new fine-grained PAT.",
        });
      }
    } else {
      checks.push({ id: "github_token", section: "config", label: "GitHub token", level: "ok", detail: "set" });
    }
  }

  if (!parts) {
    checks.push({
      id: "github_repo", section: "config", label: "Repository", level: "error",
      detail: "GITHUB_REPO is not set, or is not owner/repo",
      fix: "Set GITHUB_REPO to the repository Kodex should operate on, e.g. acme/storefront.",
    });
  } else if (deep && env.GITHUB_TOKEN) {
    try {
      const gh = ghClient();
      const { data } = await withTimeout(gh.rest.repos.get({ owner: parts.owner, repo: parts.repo }));
      const canPush = Boolean(data.permissions?.push);
      checks.push({
        id: "github_repo", section: "config", label: "Repository",
        level: canPush ? "ok" : "error",
        detail: canPush
          ? `reachable · default branch: ${data.default_branch} · Contents: write`
          : "read-only — commits will fail",
        secretDetail: data.full_name,
        fix: canPush ? undefined : "Set Contents to **Read and write** on the fine-grained token.",
      });

      try {
        await withTimeout(gh.rest.repos.getBranchProtection({
          owner: parts.owner, repo: parts.repo, branch: data.default_branch,
        }));
        checks.push({
          id: "branch_protection", section: "security", label: `Branch rule on ${data.default_branch}`,
          level: "ok", detail: "protected",
        });
      } catch {
        checks.push({
          id: "branch_protection", section: "security", label: `Branch rule on ${data.default_branch}`,
          level: "warn", detail: "not detected",
          fix: "Recommended: GitHub → Settings → Rules → New ruleset → Require a pull request. Kodex already refuses to write to the default branch; a rule makes it impossible.",
        });
      }
    } catch (e) {
      checks.push({
        id: "github_repo", section: "config", label: "Repository", level: "error",
        detail: `unreachable (${e instanceof Error ? e.message.slice(0, 80) : "error"})`,
        fix: "Check GITHUB_REPO is `owner/name` and that the PAT lists this repository under 'Only select repositories'.",
      });
    }
  } else {
    checks.push({
      id: "github_repo", section: "config", label: "Repository", level: "ok",
      detail: "configured", secretDetail: env.GITHUB_REPO,
    });
  }

  /* ── 9-11. Vercel ─────────────────────────────────────────────────────── */
  if (!env.VERCEL_TOKEN) {
    checks.push({
      id: "vercel_token", section: "config", label: "Vercel token", level: "info",
      detail: "not configured — preview tools are disabled; GitHub and database tools still work",
      fix: "Optional. Add VERCEL_TOKEN and VERCEL_PROJECT_ID to enable preview deployments and build-log self-healing.",
    });
  } else if (deep) {
    try {
      const user = await withTimeout(vercelFetch<{ user?: { username?: string } }>("/v2/user"));
      checks.push({
        id: "vercel_token", section: "config", label: "Vercel token", level: "ok",
        detail: "valid", secretDetail: user.user?.username ? `account: ${user.user.username}` : undefined,
      });
    } catch (e) {
      checks.push({
        id: "vercel_token", section: "config", label: "Vercel token", level: "error",
        detail: e instanceof Error ? e.message.slice(0, 120) : "rejected",
        fix: "Regenerate at Vercel → Account Settings → Tokens, and set VERCEL_TEAM_ID if the project belongs to a team.",
      });
    }

    if (env.VERCEL_PROJECT_ID) {
      try {
        const project = await withTimeout(
          vercelFetch<{ name?: string; link?: { org?: string; repo?: string; type?: string } }>(
            `/v9/projects/${encodeURIComponent(env.VERCEL_PROJECT_ID)}`,
          ),
        );
        const linked = project.link?.repo;
        if (!linked) {
          checks.push({
            id: "vercel_project", section: "config", label: "Vercel project", level: "warn",
            detail: "not linked to a Git repository — deployments will never be found",
            fix: "Vercel → your project → Settings → Git → Connect a repository.",
          });
        } else {
          const full = `${project.link?.org}/${linked}`;
          const matches = !parts || full.toLowerCase() === `${parts.owner}/${parts.repo}`.toLowerCase();
          checks.push({
            id: "vercel_project", section: "config", label: "Vercel project",
            level: matches ? "ok" : "warn",
            detail: matches ? "linked to the same repository" : `builds ${full}, but GITHUB_REPO is ${env.GITHUB_REPO}`,
            secretDetail: project.name,
            fix: matches ? undefined : "You would commit to one repository and watch another. Fix VERCEL_PROJECT_ID or GITHUB_REPO.",
          });
        }
      } catch (e) {
        checks.push({
          id: "vercel_project", section: "config", label: "Vercel project", level: "error",
          detail: e instanceof Error ? e.message.slice(0, 120) : "not found",
          fix: "Find the id at Vercel → Project → Settings → General → Project ID. Set VERCEL_TEAM_ID for team projects.",
        });
      }
    } else {
      checks.push({
        id: "vercel_project", section: "config", label: "Vercel project", level: "warn",
        detail: "VERCEL_PROJECT_ID is not set",
        fix: "Find it at Vercel → your app's project → Settings → General → Project ID.",
      });
    }
  } else {
    checks.push({ id: "vercel_token", section: "config", label: "Vercel token", level: "ok", detail: "set" });
  }

  /* ── 12-15. database ──────────────────────────────────────────────────── */
  const mode = resolveMode();
  checks.push({
    id: "db_mode", section: "database", label: "Mode", level: "ok",
    detail: mode === "embedded_pglite" ? "Embedded PGlite (zero-config)" : "Staging Postgres",
  });

  if (deep && env.GITHUB_TOKEN && parts) {
    try {
      const discovered = await withTimeout(discoverSchema(ghClient(), "HEAD"), 10_000);
      checks.push({
        id: "schema_source", section: "database", label: "Schema source",
        level: discovered.files.length ? "ok" : "warn",
        detail: discovered.files.length
          ? `${discovered.kind} · ${discovered.files.length} file${discovered.files.length === 1 ? "" : "s"}${discovered.fidelity === "approximate" ? " (approximate)" : ""}`
          : "none detected — the sandbox starts empty",
        fix: discovered.files.length ? undefined : "Set SCHEMA_SOURCE if your schema lives somewhere unusual.",
      });
    } catch {
      checks.push({
        id: "schema_source", section: "database", label: "Schema source", level: "warn",
        detail: "could not read the repository",
      });
    }
  }

  if (deep) {
    // The ONLY way to catch the WASM bundling failure before a model trips on it.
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

  /* ── security posture ─────────────────────────────────────────────────── */
  checks.push({
    id: "merge_policy", section: "security", label: "Autonomous merge",
    level: env.ALLOW_MERGE ? "warn" : "ok",
    detail: env.ALLOW_MERGE ? "ENABLED (ALLOW_MERGE=true)" : "disabled — the human merges",
    fix: env.ALLOW_MERGE ? "The AI can merge its own pull requests. Set ALLOW_MERGE=false unless you want that." : undefined,
  });
  checks.push({
    id: "secret_blocking", section: "security", label: "Secret path blocking", level: "ok",
    detail: ".env*, *.pem, *.key, id_rsa, credentials — blocked (.env.example is readable)",
  });

  const hasError = checks.some((c) => c.level === "error");
  const broken = checks.some((c) => c.level === "error" && ["auth_secret", "github_token", "github_repo"].includes(c.id));
  const hasWarn = checks.some((c) => c.level === "warn");

  return {
    status: broken ? "broken" : hasError || hasWarn ? "degraded" : "healthy",
    version: "1.0.0",
    checks,
    tools: 12,
  };
}
