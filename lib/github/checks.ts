import { LIMITS } from "@/lib/config/constants";
import type { GH, RepoRef } from "@/lib/github/client";
import { pMap, repoDefaultBranch, requireRepo } from "@/lib/github/client";
import { redactString } from "@/lib/guards/redact";
import { ToolError } from "@/lib/mcp/errors";
import { classify, extractStructured, type LogLine, selectErrorLines, stripAnsi } from "@/lib/vercel/logs";

const MAX_JOB_LOG_BYTES = 1_048_576; // 1 MB hard cap on single-job plain-text logs
const MAX_CHECK_RUNS = 30;
const MAX_FAILED_DETAIL_CHECKS = 5;
const MAX_ANNOTATIONS = 20;
const MAX_LOG_JOBS = 3;

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "action_required"]);

export type GetCiChecksArgs = {
  repo?: string;
  ref?: string;
  run_id?: number;
  include_logs?: boolean;
  max_lines?: number;
};

type CompactAnnotation = {
  path: string;
  start_line: number;
  end_line: number;
  level: string;
  message: string;
};

type CheckItem = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string | null;
  summary?: string;
  annotations?: CompactAnnotation[];
};

type JobLogItem = {
  job_id: number;
  job_name: string;
  run_id: number;
  conclusion: string | null;
  failed_steps: string[];
  classification?: string;
  structured_errors?: ReturnType<typeof extractStructured>;
  log_lines: string[];
  truncated?: boolean;
};

function httpStatusOf(err: unknown): number | undefined {
  if (err && typeof err === "object" && "status" in err) {
    const s = (err as { status?: unknown }).status;
    if (typeof s === "number") return s;
  }
  return undefined;
}

function decodeCappedLog(data: unknown): { text: string; truncated: boolean } {
  if (typeof data === "string") {
    if (Buffer.byteLength(data, "utf8") <= MAX_JOB_LOG_BYTES) {
      return { text: data, truncated: false };
    }
    // Keep tail up to 1 MB because CI failures occur near the end of job logs.
    const buf = Buffer.from(data, "utf8");
    const sliced = buf.subarray(buf.length - MAX_JOB_LOG_BYTES).toString("utf8");
    return { text: sliced, truncated: true };
  }
  if (data instanceof ArrayBuffer) {
    const view = new Uint8Array(data);
    const truncated = view.byteLength > MAX_JOB_LOG_BYTES;
    const slice = truncated ? view.subarray(view.byteLength - MAX_JOB_LOG_BYTES) : view;
    return { text: new TextDecoder("utf-8", { fatal: false }).decode(slice), truncated };
  }
  if (ArrayBuffer.isView(data)) {
    const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const truncated = view.byteLength > MAX_JOB_LOG_BYTES;
    const slice = truncated ? view.subarray(view.byteLength - MAX_JOB_LOG_BYTES) : view;
    return { text: new TextDecoder("utf-8", { fatal: false }).decode(slice), truncated };
  }
  return { text: "", truncated: false };
}

function parsePlainLogLines(rawText: string): LogLine[] {
  const rawLines = rawText.split(/\r?\n/);
  const out: LogLine[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const cleaned = stripAnsi(rawLines[i] ?? "")
      // Strip leading ISO timestamp injected by GitHub Actions logs.
      .replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/, "");
    if (!cleaned.trim()) continue;
    const line = cleaned.length > LIMITS.LOG_LINE_MAX_CHARS
      ? cleaned.slice(0, LIMITS.LOG_LINE_MAX_CHARS - 1) + "…"
      : cleaned;
    const isErr = /\b(error|failed|fatal|exception|ERR!)\b/i.test(line);
    out.push({
      ts: i,
      type: isErr ? "stderr" : "stdout",
      text: redactString(line),
    });
  }
  return out;
}

export async function getCiChecks(gh: GH, args: GetCiChecksArgs): Promise<Record<string, unknown>> {
  const target: RepoRef = requireRepo(args.repo);
  const includeLogs = args.include_logs ?? true;
  const maxLines = Math.min(150, Math.max(10, args.max_lines ?? LIMITS.LOG_MAX_LINES));
  const warnings: string[] = [];

  let refLabel = args.ref?.trim();
  let headSha: string | undefined;
  let explicitWorkflowRun: Awaited<ReturnType<GH["rest"]["actions"]["getWorkflowRun"]>>["data"] | undefined;
  let actionsForbidden = false;

  if (args.run_id !== undefined) {
    try {
      const { data } = await gh.rest.actions.getWorkflowRun({
        owner: target.owner,
        repo: target.repo,
        run_id: args.run_id,
      });
      explicitWorkflowRun = data;
      if (!refLabel) {
        refLabel = data.head_branch ?? data.head_sha;
      }
      headSha = data.head_sha;
    } catch (e) {
      const status = httpStatusOf(e);
      if (status === 403) {
        actionsForbidden = true;
      } else if (status === 404) {
        throw new ToolError("NOT_FOUND", `Workflow run #${args.run_id} not found in ${target.fullName}.`);
      } else {
        throw e;
      }
    }
  }

  if (!refLabel) {
    refLabel = (await repoDefaultBranch(gh, target)) ?? "main";
  }

  if (!headSha) {
    if (/^[0-9a-f]{40}$/i.test(refLabel)) {
      headSha = refLabel;
    } else {
      try {
        const { data } = await gh.rest.repos.getCommit({
          owner: target.owner,
          repo: target.repo,
          ref: refLabel,
          per_page: 1,
        });
        headSha = data.sha;
      } catch (e) {
        const status = httpStatusOf(e);
        if (status === 404 || status === 422) {
          throw new ToolError(
            "NOT_FOUND",
            `Ref "${refLabel}" was not found in ${target.fullName}.`,
            "Pass a valid branch name, tag, commit SHA, or run_id.",
          );
        }
        throw e;
      }
    }
  }

  // Fetch Check Runs and Workflow Runs concurrently, catching 403 independently.
  let checksForbidden = false;
  let checkRuns: CheckItem[] = [];
  let workflowRuns: Array<{
    id: number;
    name: string;
    status: string | null;
    conclusion: string | null;
    event: string;
    html_url: string;
  }> = [];

  const [checksRes, runsRes] = await Promise.allSettled([
    gh.rest.checks.listForRef({
      owner: target.owner,
      repo: target.repo,
      ref: headSha,
      per_page: MAX_CHECK_RUNS,
    }),
    explicitWorkflowRun
      ? Promise.resolve({ data: { workflow_runs: [explicitWorkflowRun] } })
      : gh.rest.actions.listWorkflowRunsForRepo({
          owner: target.owner,
          repo: target.repo,
          head_sha: headSha,
          per_page: 10,
        }),
  ]);

  if (checksRes.status === "fulfilled") {
    checkRuns = checksRes.value.data.check_runs.map((c) => {
      const summary = c.output?.summary?.trim();
      return {
        id: Number(c.id),
        name: c.name,
        status: c.status,
        conclusion: c.conclusion,
        html_url: c.html_url,
        ...(summary ? { summary: redactString(summary).slice(0, 500) } : {}),
      };
    });
  } else {
    const status = httpStatusOf(checksRes.reason);
    if (status === 403) {
      checksForbidden = true;
    } else if (status !== 404) {
      throw checksRes.reason;
    }
  }

  if (runsRes.status === "fulfilled") {
    workflowRuns = runsRes.value.data.workflow_runs.map((r) => ({
      id: r.id,
      name: r.name ?? "workflow",
      status: r.status,
      conclusion: r.conclusion,
      event: r.event,
      html_url: r.html_url,
    }));
  } else {
    const status = httpStatusOf(runsRes.reason);
    if (status === 403) {
      actionsForbidden = true;
    } else if (status !== 404) {
      throw runsRes.reason;
    }
  }

  if ((checksForbidden && actionsForbidden) || (checksForbidden && workflowRuns.length === 0) || (actionsForbidden && checkRuns.length === 0)) {
    return {
      status: "permission_missing",
      repo: target.fullName,
      ref: refLabel,
      head_sha: headSha,
      checks: [],
      workflow_runs: [],
      warnings: [
        "Add Checks: Read and Actions: Read to GITHUB_TOKEN to inspect CI runs and logs.",
      ],
    };
  }

  if (checksForbidden) {
    warnings.push("GITHUB_TOKEN lacks Checks: Read; check annotations unavailable.");
  }
  if (actionsForbidden) {
    warnings.push("GITHUB_TOKEN lacks Actions: Read; workflow run logs unavailable.");
  }

  // Enrich failed check runs with annotations.
  const failedChecks = checkRuns.filter((c) => c.conclusion && FAILED_CONCLUSIONS.has(c.conclusion));
  const checkIdsWithAnnotations = new Set<number>();

  if (failedChecks.length > 0 && !checksForbidden) {
    await pMap(
      failedChecks.slice(0, MAX_FAILED_DETAIL_CHECKS),
      async (check) => {
        try {
          const { data } = await gh.rest.checks.listAnnotations({
            owner: target.owner,
            repo: target.repo,
            check_run_id: check.id,
            per_page: MAX_ANNOTATIONS,
          });
          if (data.length > 0) {
            checkIdsWithAnnotations.add(check.id);
            check.annotations = data.slice(0, MAX_ANNOTATIONS).map((a) => ({
              path: a.path,
              start_line: a.start_line,
              end_line: a.end_line,
              level: a.annotation_level ?? "failure",
              message: redactString((a.message ?? a.title ?? "").trim()).slice(0, 300),
            }));
          }
        } catch (e) {
          if (httpStatusOf(e) !== 403 && httpStatusOf(e) !== 404) {
            throw e;
          }
        }
      },
      3,
    );
  }

  // Single-job plain-text log fallback only when include_logs=true and failed jobs lack annotations.
  const jobLogs: JobLogItem[] = [];
  const failedRuns = workflowRuns.filter(
    (r) => (r.conclusion && FAILED_CONCLUSIONS.has(r.conclusion)) || failedChecks.length > 0,
  );

  if (includeLogs && !actionsForbidden && failedRuns.length > 0) {
    const candidateJobs: Array<{ runId: number; jobId: number; jobName: string; conclusion: string | null; failedSteps: string[] }> = [];

    for (const run of failedRuns.slice(0, 2)) {
      try {
        const { data } = await gh.rest.actions.listJobsForWorkflowRun({
          owner: target.owner,
          repo: target.repo,
          run_id: run.id,
          per_page: 50,
        });
        for (const job of data.jobs) {
          if (!job.conclusion || !FAILED_CONCLUSIONS.has(job.conclusion)) continue;
          // Skip jobs whose matching check run already produced clear annotations.
          if (checkIdsWithAnnotations.has(job.id)) continue;
          const failedSteps = (job.steps ?? [])
            .filter((s) => s.conclusion && FAILED_CONCLUSIONS.has(s.conclusion))
            .map((s) => s.name);
          candidateJobs.push({
            runId: run.id,
            jobId: job.id,
            jobName: job.name,
            conclusion: job.conclusion,
            failedSteps,
          });
        }
      } catch (e) {
        if (httpStatusOf(e) === 403) {
          actionsForbidden = true;
          warnings.push("GITHUB_TOKEN lacks Actions: Read; single-job logs unavailable.");
          break;
        }
      }
    }

    if (candidateJobs.length > 0) {
      const results = await pMap(
        candidateJobs.slice(0, MAX_LOG_JOBS),
        async (job): Promise<JobLogItem | null> => {
          try {
            const res = await gh.rest.actions.downloadJobLogsForWorkflowRun({
              owner: target.owner,
              repo: target.repo,
              job_id: job.jobId,
            });
            const { text, truncated } = decodeCappedLog(res.data);
            const lines = parsePlainLogLines(text);
            const selected = selectErrorLines(lines, maxLines).map((l) => redactString(l));
            const structured = extractStructured(lines);
            const cls = lines.length > 0 ? classify(lines) : undefined;
            return {
              job_id: job.jobId,
              job_name: job.jobName,
              run_id: job.runId,
              conclusion: job.conclusion,
              failed_steps: job.failedSteps,
              ...(cls ? { classification: cls.classification } : {}),
              ...(structured.length > 0 ? { structured_errors: structured } : {}),
              log_lines: selected.length > 0 ? selected : lines.slice(-Math.min(20, maxLines)).map((l) => redactString(l.text)),
              ...(truncated ? { truncated: true } : {}),
            };
          } catch (e) {
            const st = httpStatusOf(e);
            if (st === 403) {
              warnings.push(`Actions: Read permission required to read logs for job "${job.jobName}".`);
              return null;
            }
            if (st === 404 || st === 410) {
              warnings.push(`Logs expired or unavailable for job "${job.jobName}".`);
              return null;
            }
            throw e;
          }
        },
        2,
      );
      for (const r of results) {
        if (r.status === "fulfilled" && r.value) jobLogs.push(r.value);
      }
    }
  }

  let overallStatus: "passing" | "failure" | "pending" | "none" = "none";
  const allConclusions = [
    ...checkRuns.map((c) => c.conclusion),
    ...workflowRuns.map((r) => r.conclusion),
  ];
  const anyPending =
    checkRuns.some((c) => c.status !== "completed") ||
    workflowRuns.some((r) => r.status !== "completed");

  if (allConclusions.some((c) => c !== null && FAILED_CONCLUSIONS.has(c))) {
    overallStatus = "failure";
  } else if (anyPending) {
    overallStatus = "pending";
  } else if (checkRuns.length > 0 || workflowRuns.length > 0) {
    overallStatus = "passing";
  }

  return {
    status: overallStatus,
    repo: target.fullName,
    ref: refLabel,
    head_sha: headSha,
    checks: checkRuns,
    workflow_runs: workflowRuns,
    ...(jobLogs.length > 0 ? { job_logs: jobLogs } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
