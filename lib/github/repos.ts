import { type GH, type PushableRepo, listPushableRepos } from "@/lib/github/client";
import { ToolError, httpStatus, toToolError } from "@/lib/mcp/errors";
import {
  getVercelRepoProjectMap,
  invalidateVercelProjectCache,
  vercelConfigured,
  vercelFetch,
} from "@/lib/vercel/client";

export type RepoListItem = PushableRepo & {
  vercel_project_id?: string;
  vercel_project_name?: string;
};

export async function listRepos(
  gh: GH,
  args: { include_vercel?: boolean } = {},
): Promise<{
  count: number;
  repos: RepoListItem[];
  vercel_warning?: string;
}> {
  const pushable = await listPushableRepos(gh);

  let vercelMap: Map<string, { id: string; name: string }> | null = null;
  let vercelWarning: string | undefined;

  if (args.include_vercel !== false && vercelConfigured()) {
    try {
      vercelMap = await getVercelRepoProjectMap();
    } catch (e) {
      vercelWarning = `Could not auto-match Vercel projects: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  const repos: RepoListItem[] = pushable.map((r) => {
    const match = vercelMap?.get(r.full_name.toLowerCase());
    return {
      ...r,
      ...(match ? { vercel_project_id: match.id, vercel_project_name: match.name } : {}),
    };
  });

  return {
    count: repos.length,
    repos,
    ...(vercelWarning ? { vercel_warning: vercelWarning } : {}),
  };
}

function toVercelProjectName(repoName: string): string {
  const slug = repoName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
  return slug || "kodex-app";
}

export async function createRepo(
  gh: GH,
  args: {
    name: string;
    description?: string;
    private?: boolean;
    auto_init?: boolean;
    link_vercel?: boolean;
    framework?: string;
  },
): Promise<{
  repo: {
    full_name: string;
    url: string;
    default_branch: string;
    private: boolean;
  };
  vercel_project?: { id: string; name: string };
  vercel_warning?: string;
  next_step: string;
}> {
  let created: { full_name: string; html_url: string; default_branch?: string; private: boolean };
  try {
    const { data } = await gh.rest.repos.createForAuthenticatedUser({
      name: args.name,
      ...(args.description ? { description: args.description } : {}),
      private: args.private ?? true,
      auto_init: args.auto_init ?? true,
    });
    created = data;
  } catch (e) {
    if (httpStatus(e) === 403) {
      throw new ToolError(
        "NOT_CONFIGURED",
        "GitHub rejected repository creation (403).",
        "Fine-grained PATs locked to 'Only select repositories' cannot create new repositories. Either create the repo on GitHub and grant token access, or use a token with repository-creation permissions.",
      );
    }
    throw toToolError(e, `creating repository "${args.name}"`);
  }

  let vercelProject: { id: string; name: string } | undefined;
  let vercelWarning: string | undefined;

  if (args.link_vercel && vercelConfigured()) {
    try {
      const proj = await vercelFetch<{ id?: string; name?: string }>("/v10/projects", {
        method: "POST",
        body: {
          name: toVercelProjectName(args.name),
          ...(args.framework ? { framework: args.framework } : {}),
          gitRepository: { type: "github", repo: created.full_name },
        },
      });
      invalidateVercelProjectCache();
      if (proj.id && proj.name) {
        vercelProject = { id: proj.id, name: proj.name };
      }
    } catch (e) {
      vercelWarning =
        `GitHub repo created, but Vercel linking failed (${e instanceof Error ? e.message : String(e)}). ` +
        "Ensure the Vercel GitHub App has access to this repository under Vercel -> Project Settings -> Git, or link it manually.";
    }
  } else if (args.link_vercel && !vercelConfigured()) {
    vercelWarning = "KODEX_VERCEL_TOKEN is not set, so Vercel project linking was skipped.";
  }

  return {
    repo: {
      full_name: created.full_name,
      url: created.html_url,
      default_branch: created.default_branch ?? "main",
      private: Boolean(created.private),
    },
    ...(vercelProject ? { vercel_project: vercelProject } : {}),
    ...(vercelWarning ? { vercel_warning: vercelWarning } : {}),
    next_step: `Call scan_repo_structure or create_branch with repo='${created.full_name}' to start working.`,
  };
}
