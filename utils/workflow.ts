import { parse } from "yaml";
import { z } from "zod";
import { log } from "./cli.ts";
import type { OctokitWithPlugins } from "./github.ts";
import type { resolveRunTimeout } from "./time.ts";

interface ResolveRunParams {
  octokit: OctokitWithPlugins;
}

/** a `timeout-minutes` GitHub enforces on this run, as the instant the run must stop by */
export interface JobLimit {
  at: number;
  scope: "job" | "step";
  minutes: number;
}

export interface ResolveRunResult {
  runId: number | undefined;
  jobId: string | undefined;
  jobLimit: JobLimit | undefined;
}

type WorkflowJob = Awaited<
  ReturnType<OctokitWithPlugins["rest"]["actions"]["listJobsForWorkflowRun"]>
>["data"]["jobs"][number];

/** room for the timeout path to report the run before GitHub cancels it */
const CANCEL_MARGIN_MS = 60_000;

/** an expression or a typo reads as unset rather than failing the parse */
const timeoutMinutes = z.number().positive().optional().catch(undefined);
const optionalString = z.string().optional().catch(undefined);
const WorkflowFile = z.object({
  jobs: z.record(
    z.string(),
    z.object({
      "timeout-minutes": timeoutMinutes,
      steps: z
        .array(
          z.object({ id: optionalString, uses: optionalString, "timeout-minutes": timeoutMinutes })
        )
        .optional(),
    })
  ),
});

/**
 * Resolve GitHub Actions workflow run context.
 * Uses GITHUB_REPOSITORY and GITHUB_RUN_ID env vars.
 */
export async function resolveRun(params: ResolveRunParams): Promise<ResolveRunResult> {
  const runId = process.env.GITHUB_RUN_ID
    ? Number.parseInt(process.env.GITHUB_RUN_ID, 10)
    : undefined;
  const githubRepo = process.env.GITHUB_REPOSITORY;
  if (!githubRepo || !githubRepo.includes("/")) {
    throw new Error(`GITHUB_REPOSITORY env var must be set to "owner/repo", got: ${githubRepo}`);
  }
  const [owner, repo] = githubRepo.split("/");
  const none = { runId, jobId: undefined, jobLimit: undefined };

  // jobId is purely cosmetic — only used to deep-link "View workflow run"
  // footers to the specific job. Tolerate any failure (e.g. test harness
  // running with the host's GITHUB_RUN_ID against a different repo's MCP
  // token, which 404s; this happens since #750 dropped the env allowlist
  // and now passes GITHUB_RUN_ID + GITHUB_JOB through to the test container)
  // and fall back to the run-level link.
  // the job limit degrades the same way, to the run's own timer alone.
  if (!runId) return none;
  try {
    const jobs = await params.octokit.rest.actions.listJobsForWorkflowRun({
      owner,
      repo,
      run_id: runId,
      per_page: 100,
    });
    // a runner holds one job at a time, so its name finds ours even under a job `name:`
    const job = jobs.data.jobs.find(
      (job) => job.status === "in_progress" && job.runner_name === process.env.RUNNER_NAME
    );
    if (!job) return none;
    log.debug(`» found job ID: ${job.id}`);
    const jobLimit = await getJobLimit(params, job).catch((err) => {
      log.debug(`» job time limit lookup failed (run timer only): ${errorMessage(err)}`);
      return undefined;
    });
    return { runId, jobId: String(job.id), jobLimit };
  } catch (err) {
    log.debug(`» job lookup failed (no job link or job time limit): ${errorMessage(err)}`);
    return none;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * GitHub exposes no `timeout-minutes` at runtime, so it is read from the workflow file at the
 * commit the run started from, and counted from the job's and this step's own start.
 */
async function getJobLimit(
  params: ResolveRunParams,
  job: WorkflowJob
): Promise<JobLimit | undefined> {
  const workflowRef = /^([^/]+)\/([^/]+)\/(.+?)@/.exec(process.env.GITHUB_WORKFLOW_REF ?? "");
  const sha = process.env.GITHUB_WORKFLOW_SHA;
  const jobKey = process.env.GITHUB_JOB;
  if (!workflowRef || !sha || !jobKey) return undefined;
  const file = await params.octokit.rest.repos.getContent({
    owner: workflowRef[1],
    repo: workflowRef[2],
    path: workflowRef[3],
    ref: sha,
  });
  if (Array.isArray(file.data) || file.data.type !== "file") return undefined;
  const yaml = Buffer.from(file.data.content, "base64").toString();
  const jobConfig = WorkflowFile.safeParse(parse(yaml)).data?.jobs[jobKey];
  if (!jobConfig) return undefined;

  const actionRepo = process.env.GITHUB_ACTION_REPOSITORY?.toLowerCase();
  const steps = jobConfig.steps ?? [];
  // the id first; a `uses:` may name a path in the repo (`pullfrog/pullfrog/pinned@sha`)
  const step =
    steps.find((step) => step.id !== undefined && step.id === process.env.GITHUB_ACTION) ??
    steps.find((step) => {
      const uses = step.uses?.toLowerCase();
      return (
        !!actionRepo &&
        !!uses &&
        (uses.startsWith(`${actionRepo}@`) || uses.startsWith(`${actionRepo}/`))
      );
    });
  const stepStartedAt = job.steps?.find((step) => step.status === "in_progress")?.started_at;
  const limits = [
    limitFrom({ scope: "job", minutes: jobConfig["timeout-minutes"], startedAt: job.started_at }),
    limitFrom({ scope: "step", minutes: step?.["timeout-minutes"], startedAt: stepStartedAt }),
  ].filter((limit) => limit !== undefined);
  return limits.sort((a, b) => a.at - b.at)[0];
}

function limitFrom(params: {
  scope: JobLimit["scope"];
  minutes: number | undefined;
  startedAt: string | null | undefined;
}): JobLimit | undefined {
  if (params.minutes === undefined || !params.startedAt) return undefined;
  return {
    at: Date.parse(params.startedAt) + params.minutes * 60_000 - CANCEL_MARGIN_MS,
    scope: params.scope,
    minutes: params.minutes,
  };
}

/**
 * The run's deadline: the earlier of its own timer and the job's `timeout-minutes`, so the
 * wrap-up reserve before it fires on a job GitHub would cancel first. Undefined only under
 * --notimeout with no job limit.
 */
export function resolveDeadline(params: {
  runTimeout: ReturnType<typeof resolveRunTimeout>;
  jobLimit: JobLimit | undefined;
}) {
  const own = params.runTimeout && {
    at: Date.now() + params.runTimeout.ms,
    message: `agent run timed out after ${params.runTimeout.label}`,
  };
  const job = params.jobLimit && {
    at: params.jobLimit.at,
    message: `agent run timed out ahead of the ${params.jobLimit.scope}'s timeout-minutes: ${params.jobLimit.minutes}`,
  };
  if (!own || (job && job.at < own.at)) return job;
  return own;
}
