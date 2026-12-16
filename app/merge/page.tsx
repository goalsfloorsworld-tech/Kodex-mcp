import { cookies } from "next/headers";
import Link from "next/link";
import { KodexLogo } from "@/components/KodexLogo";
import { MergeConfirmForm } from "@/components/MergeConfirmForm";
import { UnlockForm } from "@/components/UnlockForm";
import { Badge, Card, Code } from "@/components/ui/primitives";
import { UI_COOKIE, isDashboardConfigured, isUnlocked } from "@/lib/checks/unlock";
import { env } from "@/lib/config/env";
import { MIN_DASHBOARD_PASSWORD_LEN } from "@/lib/config/runtime";
import { ghClient, parseRepoRef } from "@/lib/github/client";
import { verifyMergeChallenge } from "@/lib/github/merge-gate";
import { redactString } from "@/lib/guards/redact";

export const dynamic = "force-dynamic";
export const revalidate = 0;

function renderErrorCard(title: string, message: string) {
  return (
    <div className="min-h-[100dvh] w-full">
      <header className="border-b border-[var(--color-border)] bg-[var(--color-panel)]/60">
        <div className="mx-auto flex w-full max-w-[760px] items-center justify-between gap-4 px-5 py-4">
          <Link href="/" className="flex items-center gap-2.5 text-sm font-semibold tracking-tight text-[var(--color-fg)]">
            <KodexLogo size={22} />
            kodex-mcp
          </Link>
          <UnlockForm unlocked={true} />
        </div>
      </header>
      <main className="mx-auto w-full max-w-[760px] px-5 py-8">
        <Card title={title} right={<Badge tone="err">Blocked</Badge>}>
          <div className="space-y-4 p-4">
            <p className="text-xs leading-relaxed text-red-300">{message}</p>
            <Link
              href="/"
              className="inline-flex rounded-md border border-[var(--color-border)] px-3 py-1.5 text-xs font-medium text-[var(--color-fg)] hover:border-white/25"
            >
              Back to dashboard
            </Link>
          </div>
        </Card>
      </main>
    </div>
  );
}

export default async function MergeApprovalPage({
  searchParams,
}: {
  searchParams: Promise<{ challenge?: string }>;
}) {
  const store = await cookies();
  const dashboardConfigured = isDashboardConfigured();
  const unlocked = dashboardConfigured && isUnlocked(store.get(UI_COOKIE)?.value);

  if (!dashboardConfigured) {
    return (
      <main className="mx-auto flex min-h-[100dvh] w-full max-w-[420px] flex-col justify-center px-6 py-12">
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] p-6">
          <div className="mb-5 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <KodexLogo size={22} />
              <span className="text-sm font-semibold tracking-tight">kodex-mcp</span>
            </div>
            <Badge tone="err">Setup required</Badge>
          </div>
          <h1 className="text-base font-medium text-[var(--color-fg)]">Dashboard password not set</h1>
          <p className="mt-2 text-xs leading-relaxed text-[var(--color-muted)]">
            Set <Code>DASHBOARD_PASSWORD</Code> (minimum {MIN_DASHBOARD_PASSWORD_LEN} characters) in Vercel
            Environment Variables and redeploy before approving merges.
          </p>
        </div>
      </main>
    );
  }

  if (!unlocked) {
    return (
      <main className="mx-auto flex min-h-[100dvh] w-full max-w-[380px] flex-col justify-center px-6 py-12">
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] p-6">
          <div className="mb-6 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <KodexLogo size={22} />
              <span className="text-sm font-semibold tracking-tight">kodex-mcp</span>
            </div>
            <Badge tone="muted">Locked</Badge>
          </div>

          <h1 className="text-base font-medium tracking-tight text-[var(--color-fg)]">Sign in to approve merge</h1>
          <p className="mt-1 mb-5 text-xs text-[var(--color-muted)]">
            Enter your <Code>DASHBOARD_PASSWORD</Code> to review and confirm this pull request merge.
          </p>

          <UnlockForm unlocked={false} />
        </div>
      </main>
    );
  }

  if (!env.ALLOW_MERGE) {
    return renderErrorCard(
      "Merge disabled",
      "ALLOW_MERGE is not enabled on this deployment. Set ALLOW_MERGE=true in Vercel Environment Variables to use 1-click merge approvals.",
    );
  }

  const { challenge: rawChallenge } = await searchParams;
  const challengeToken = rawChallenge?.trim() ?? "";
  if (!challengeToken) {
    return renderErrorCard(
      "Missing challenge",
      "No merge approval challenge was provided in the URL. Ask the AI to run merge_pr to generate a fresh link.",
    );
  }

  let challenge;
  try {
    challenge = verifyMergeChallenge(challengeToken);
  } catch (e) {
    return renderErrorCard(
      "Invalid or expired approval link",
      redactString(e instanceof Error ? e.message : String(e)),
    );
  }

  const repoRef = parseRepoRef(challenge.repo);
  if (!repoRef) {
    return renderErrorCard("Invalid repository", `Malformed repository "${challenge.repo}" in approval challenge.`);
  }

  let pr;
  try {
    const res = await ghClient().rest.pulls.get({
      owner: repoRef.owner,
      repo: repoRef.repo,
      pull_number: challenge.pr_number,
    });
    pr = res.data;
  } catch (e) {
    return renderErrorCard(
      "Failed to load pull request",
      redactString(e instanceof Error ? e.message : String(e)),
    );
  }

  const expiresInMinutes = Math.max(1, Math.ceil((challenge.exp - Math.floor(Date.now() / 1000)) / 60));
  const headDrifted = pr.head.sha !== challenge.head_sha;

  return (
    <div className="min-h-[100dvh] w-full">
      <header className="border-b border-[var(--color-border)] bg-[var(--color-panel)]/60">
        <div className="mx-auto flex w-full max-w-[760px] items-center justify-between gap-4 px-5 py-4">
          <Link href="/" className="flex items-center gap-2.5 text-sm font-semibold tracking-tight text-[var(--color-fg)]">
            <KodexLogo size={22} />
            kodex-mcp
          </Link>
          <div className="flex items-center gap-2">
            <Badge tone="warn">Human Merge Gate</Badge>
            <UnlockForm unlocked={true} />
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[760px] space-y-5 px-5 py-8">
        <Card
          title={`${challenge.repo} · PR #${pr.number}`}
          right={
            pr.merged ? (
              <Badge tone="ok">Merged</Badge>
            ) : headDrifted ? (
              <Badge tone="err">Head SHA changed</Badge>
            ) : (
              <Badge tone="warn">Expires in ~{expiresInMinutes}m</Badge>
            )
          }
        >
          <div className="space-y-3 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h1 className="text-sm font-semibold text-[var(--color-fg)]">{pr.title}</h1>
                <p className="mt-1 font-mono text-xs text-[var(--color-muted)]">
                  {pr.head.ref} → {pr.base.ref}
                </p>
              </div>
              <a
                href={pr.html_url}
                target="_blank"
                rel="noreferrer"
                className="rounded border border-[var(--color-border)] px-2.5 py-1 text-xs text-[var(--color-fg)] hover:border-white/25"
              >
                GitHub PR ↗
              </a>
            </div>

            <div className="grid grid-cols-2 gap-3 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-3 text-xs sm:grid-cols-4">
              <div>
                <div className="text-[0.68rem] text-[var(--color-muted)]">Approved SHA</div>
                <div className="mt-0.5 font-mono text-[var(--color-fg)]">{challenge.head_sha.slice(0, 7)}</div>
              </div>
              <div>
                <div className="text-[0.68rem] text-[var(--color-muted)]">Additions</div>
                <div className="mt-0.5 font-mono text-emerald-300">+{pr.additions ?? 0}</div>
              </div>
              <div>
                <div className="text-[0.68rem] text-[var(--color-muted)]">Deletions</div>
                <div className="mt-0.5 font-mono text-red-300">-{pr.deletions ?? 0}</div>
              </div>
              <div>
                <div className="text-[0.68rem] text-[var(--color-muted)]">Changed files</div>
                <div className="mt-0.5 font-mono text-[var(--color-fg)]">{pr.changed_files ?? 0}</div>
              </div>
            </div>
          </div>

          {pr.merged ? (
            <div className="space-y-3 p-4">
              <div className="rounded-md border border-emerald-500/30 bg-emerald-500/[0.06] px-3.5 py-3 text-xs text-emerald-200">
                Pull request #{pr.number} is already merged
                {pr.merge_commit_sha ? ` (${pr.merge_commit_sha})` : ""}.
              </div>
            </div>
          ) : pr.state !== "open" ? (
            <div className="p-4 text-xs text-red-300">
              Pull request #{pr.number} is closed and cannot be merged.
            </div>
          ) : headDrifted ? (
            <div className="space-y-2 p-4 text-xs text-red-300">
              <p className="font-medium">New commits landed after this approval link was issued.</p>
              <p className="text-[var(--color-muted)]">
                Expected SHA <Code>{challenge.head_sha.slice(0, 7)}</Code>, found{" "}
                <Code>{pr.head.sha.slice(0, 7)}</Code>. Ask the AI to re-run <Code>merge_pr</Code> so CI and preview
                gates verify the latest commit.
              </p>
            </div>
          ) : (
            <MergeConfirmForm
              challenge={challengeToken}
              mergeMethod={challenge.merge_method}
              deleteBranch={challenge.delete_branch_after_merge}
            />
          )}
        </Card>
      </main>
    </div>
  );
}
