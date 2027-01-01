import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { isIssueTarget, type PayloadEvent, runFileEditPath } from "../external.ts";
import { LIFECYCLE_HOOK_TIMEOUT_MS } from "../lifecycle.ts";
import { NON_COMMITTING_MODES } from "../modes.ts";
import { primaryRepoState, type ToolState } from "../toolState.ts";
import { watchdogBudgetMs } from "../utils/activity.ts";
import { log } from "../utils/cli.ts";
import { LEARNINGS_BUDGET, LEARNINGS_SHRINK_TARGET } from "../utils/learningsTruncate.ts";
import {
  SPAWN_ACTIVITY_TIMEOUT_CODE,
  SPAWN_TIMEOUT_CODE,
  SpawnTimeoutError,
  spawn,
} from "../utils/subprocess.ts";
import { uncommittedEdits } from "../utils/worktree.ts";
import {
  type AgentResult,
  type AgentRunContext,
  type AgentUsage,
  buildCommitPrompt,
  DEADLINE_RESERVE_MS,
  hasPostRunIssues,
  MAX_POST_RUN_RETRIES,
  mergeAgentUsage,
  type PostRunIssues,
  REFLECTION_BUDGET_MS,
  SHRINK_REFLECTION_BUDGET_MS,
  type StopHookFailure,
  type SummaryStale,
  type UnsubmittedReview,
} from "./shared.ts";

/** what the run left uncommitted in the primary checkout. routed through `$()` so it is sandboxed with a
 * filtered env in CI — a planted `~/.gitconfig` core.fsmonitor / hooksPath / filter
 * then fires in a fresh PID namespace, not the action process. `$()` throws on
 * non-zero → the catch returns "". kept here (action-runtime) rather than in the
 * broadly-shared `shared.ts` so the shell sandbox stays out of the root TS program. */
export function getGitStatus(toolState: ToolState): string {
  try {
    const start = primaryRepoState(toolState).dirtyAtStart;
    return uncommittedEdits({ cwd: process.cwd(), start });
  } catch {
    return "";
  }
}

type ReviewGateContext = { toolState: ToolState; payload: { event: PayloadEvent } };

/**
 * derive "agent picked a review mode but never produced visible output" from
 * the literal facts on `toolState`. returns the exit still owed when the gate
 * should fire, `null` otherwise — pure read, no side effects, safe to invoke
 * after every agent attempt.
 *
 * the gate is anchored to `hadProgressComment` so silent runs (non-issue
 * events, dispatcher skipped seeding) don't fire a nudge there's no UI for.
 * `expectsReviewOutput` overrides that anchor for runs where the dispatcher
 * deliberately skipped seeding under `progressComments: disabled` — those still
 * owe a review, and reading "no comment" as "no UI" would silently retire the gate.
 *
 * `Review` and `IncrementalReview` have different valid exits:
 *   - Review: only `create_pull_request_review` counts. `report_progress` is
 *     not a substitute — a Review run that exits with just a summary comment
 *     has produced nothing reviewable on the PR. a review the run posted another
 *     way lands on the same record: see `adoptPostedReview`.
 *   - Review on an issue target: there is no PR to submit against, so the
 *     comment it posted is the deliverable, unless it reviewed a PR it named.
 *   - IncrementalReview: `report_progress` is a legitimate "no review
 *     warranted" exit, so either toolState flag short-circuits.
 * splitting per mode also closes the bypass where a subagent (e.g. a
 * `task`-dispatched `reviewfrog` lens) calls `report_progress` and silences
 * the gate even though the orchestrator never submitted a review.
 */
export function getUnsubmittedReview(
  ctx: ReviewGateContext,
  expectsReviewOutput = ctx.toolState.hadProgressComment
): UnsubmittedReview | null {
  const toolState = ctx.toolState;
  const mode = toolState.selectedMode;
  if (!expectsReviewOutput) return null;
  // a standalone comment on this target counts as the visible signal this gate
  // exists to guarantee — and it makes report_progress a declined no-op, so
  // finalSummaryWritten alone would nag a run that did deliver output.
  const delivered =
    toolState.review ||
    toolState.finalSummaryWritten ||
    toolState.standaloneCommentId !== undefined;
  if (mode === "Review") {
    if (isIssueTarget(ctx.payload.event)) return delivered ? null : "ReviewOnIssue";
    return toolState.review ? null : "Review";
  }
  if (mode === "IncrementalReview") return delivered ? null : "IncrementalReview";
  return null;
}

/** a write GitHub hasn't answered may still post; past this the run keeps its failure. */
const WRITES_SETTLE_MS = 15_000;

/**
 * whether a review run's deliverable is already on the PR, whatever the agent is still doing. a
 * write the agent died during is waited out first: its review can land after the agent exits (#1869).
 */
export async function hasDeliveredReview(ctx: ReviewGateContext): Promise<boolean> {
  const mode = ctx.toolState.selectedMode;
  if (mode !== "Review" && mode !== "IncrementalReview") return false;
  // a write can only add a deliverable, so a run that already has one waits for nothing
  if (getUnsubmittedReview(ctx, true) === null) return true;
  const writes = [...ctx.toolState.writesInFlight];
  if (writes.length === 0) return false;
  log.info(`» waiting for ${writes.length} tool call(s) still in flight`);
  const deadline = new AbortController();
  await Promise.race([
    Promise.allSettled(writes),
    sleep(WRITES_SETTLE_MS, undefined, { signal: deadline.signal }).catch(() => {}),
  ]);
  deadline.abort();
  return getUnsubmittedReview(ctx, true) === null;
}

/**
 * a turn that dies after the review posted (activity timeout, usage limit, a killed server) has
 * still delivered the run, so it reports success. only review modes have an authoritative
 * "delivered" fact; every other mode keeps its failure (#1618).
 */
async function recoverDeliveredReview<R extends AgentResult>(
  ctx: ReviewGateContext,
  result: R
): Promise<R> {
  if (result.success || !(await hasDeliveredReview(ctx))) return result;
  log.warning(
    `» review already posted; not failing the run on: ${result.error ?? "unknown error"}`
  );
  return { ...result, success: true, error: undefined };
}

/**
 * whether this run owes visible review output. normally "a progress comment was seeded",
 * but seeding is skipped under `progressComments: disabled` and can also fail outright
 * (archived repo, locked conversation, 403) — so fall back to the two facts seeding itself
 * depends on, which is what the dispatcher gates comment creation on.
 *
 * deliberate consequence: on a repo whose comment surface is unwritable the review cannot
 * post either, so the run burns its retries and ends red rather than green-with-nothing.
 * that is the point — it delivered nothing.
 */
function expectsReviewOutput(ctx: AgentRunContext): boolean {
  if (ctx.toolState.hadProgressComment) return true;
  return ctx.payload.event.silent !== true && ctx.payload.event.issue_number !== undefined;
}

/**
 * hook output can flow into two size-sensitive places: the LLM resume prompt
 * (context window) and AgentResult.error (surfaced in GitHub comments capped
 * at 65535 chars). truncate the tail to keep both bounded; the tail is
 * usually the most actionable part of a failing script's output.
 */
const MAX_HOOK_OUTPUT_CHARS = 4096;

function truncateHookOutput(raw: string): string {
  if (raw.length <= MAX_HOOK_OUTPUT_CHARS) return raw;
  return `...(truncated, showing last ${MAX_HOOK_OUTPUT_CHARS} chars)\n${raw.slice(-MAX_HOOK_OUTPUT_CHARS)}`;
}

/**
 * run the user-configured stop hook.
 *
 * parallel to `executeLifecycleHook` (which soft-fails with a warning), but
 * returns structured output so agent harnesses can feed the failure back into
 * the session as a resume prompt.
 *
 * - non-zero exit → `StopHookFailure`, actionable: the output is fed to the
 *   agent so it can fix the underlying issue.
 * - timeout / spawn error → null, treated as passed: we can't usefully ask the
 *   agent to fix an infrastructure problem, and retrying would risk infinite
 *   loops.
 */
export async function executeStopHook(script: string): Promise<StopHookFailure | null> {
  log.info("» executing stop hook...");
  try {
    const result = await spawn({
      cmd: "bash",
      args: ["-c", script],
      env: process.env,
      timeout: LIFECYCLE_HOOK_TIMEOUT_MS,
      activityTimeout: 0,
      onStdout: (chunk) => process.stdout.write(chunk),
      onStderr: (chunk) => process.stderr.write(chunk),
    });
    if (result.exitCode === 0) {
      log.info("» stop hook passed");
      return null;
    }
    // include both streams — scripts often emit a benign warning to stderr
    // and the actionable error to stdout (or vice versa), and picking one
    // starves the agent of the diagnostic it needs. stderr-first so stdout
    // (typically longer, where truncation is more likely to bite) keeps its
    // tail — summaries/totals usually live at the end.
    const combined = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n");
    const output = truncateHookOutput(combined);
    log.info(`» stop hook failed with exit code ${result.exitCode}`);
    return { exitCode: result.exitCode, output };
  } catch (err) {
    const isTimeout =
      err instanceof SpawnTimeoutError &&
      (err.code === SPAWN_TIMEOUT_CODE || err.code === SPAWN_ACTIVITY_TIMEOUT_CODE);
    const msg = err instanceof Error ? err.message : String(err);
    log.warning(
      `stop hook ${isTimeout ? "timed out" : "failed to spawn"}: ${msg} — skipping retry`
    );
    return null;
  }
}

export function buildStopHookPrompt(failure: StopHookFailure): string {
  return [
    `STOP HOOK FAILED — the repo-configured stop hook exited with code ${failure.exitCode}. your work is not done until the hook exits cleanly. address the issue below and push any resulting changes to a pull request.`,
    "",
    "```",
    failure.output || "(no output)",
    "```",
  ].join("\n");
}

/** check whether the seeded summary file is byte-identical to its seed.
 * a missing or unreadable file returns false (don't nudge — the agent
 * may have legitimately deleted it, or the seed step failed; the read-
 * back path in main.ts handles both cases by skipping persist). */
async function isSummaryUnchanged(filePath: string, seed: string): Promise<boolean> {
  try {
    const current = await readFile(filePath, "utf8");
    return current === seed;
  } catch {
    return false;
  }
}

export function buildSummaryStalePrompt(issue: SummaryStale): string {
  return [
    `PR SUMMARY UNTOUCHED — the rolling PR summary file at \`${issue.filePath}\` is byte-identical to its seed; this run did not edit it.`,
    "",
    `review the diff and update the file in place ${issue.editPath} to reflect what changed in the PR. update intent, key changes, and any risks worth flagging — keep the existing section headings stable so incremental runs produce clean diffs.`,
    "",
    "if the diff is genuinely too small or noisy to warrant rewriting (e.g. a one-line typo fix, a comment tweak, a formatting-only change), it's fine to leave the structure as-is — but at minimum confirm you considered it by appending one line to the appropriate section noting the run. silence is not an option; the snapshot is what the next review run reads as context.",
  ].join("\n");
}

export function buildUnsubmittedReviewPrompt(mode: UnsubmittedReview): string {
  if (mode === "ReviewOnIssue") {
    return [
      "MISSING OUTPUT — you selected Review mode on an issue, which has no pull request to review, and stopped without posting anything. the user has no visible signal that this run produced anything.",
      "",
      "call `report_progress` now with your findings. if the task named a PR, call `create_pull_request_review` on that PR instead.",
      "",
      "do NOT stop again until one of those tools has been called successfully.",
    ].join("\n");
  }
  // mode-aware: Review mode's contract is "always submit one review" — its
  // mode prompt forbids `report_progress`, so the nudge here must not offer
  // it as an exit. IncrementalReview legitimately allows a report_progress
  // exit when there are no new issues since the last review (mode prompt
  // step 8), so the nudge mirrors that contract.
  if (mode === "Review") {
    return [
      `MISSING REVIEW OUTPUT — you selected Review mode but stopped without calling \`create_pull_request_review\`. the user has no visible signal that this run produced anything; the progress comment will be deleted on exit and no review will appear on the PR.`,
      "",
      "call `create_pull_request_review` now with your aggregated review (body + inline comments). pick the tier per the mode prompt — Review mode has no no-submit exit, so even informational `> ✅ No new issues found.` reviews must be submitted (with `approved: true`, or with neither verdict flag if the repo or request forbids approving). the first call may error once with a diff-coverage nudge — retry the same call to proceed.",
      "",
      "do NOT stop again until `create_pull_request_review` has been called successfully.",
    ].join("\n");
  }
  return [
    `MISSING REVIEW OUTPUT — you selected IncrementalReview mode but stopped without calling \`create_pull_request_review\` or \`report_progress\`. the user has no visible signal that this run produced anything; the progress comment will be deleted on exit and no review will appear on the PR.`,
    "",
    "do exactly one of:",
    "- if you have findings: call `create_pull_request_review` now with your aggregated review (body + inline comments). the first call may error once with a diff-coverage nudge — retry the same call to proceed.",
    "- if there are genuinely no actionable findings since the last review (e.g. only formatting / comment / lockfile changes): call `report_progress` with `no_review_needed: true` and a 1-2 sentence summary explaining that no review was warranted.",
    "",
    "do NOT stop again until one of those tools has been called successfully.",
  ].join("\n");
}

/**
 * check the post-run gates: did the stop hook pass, is the working tree
 * clean, and (when applicable) did the agent touch the rolling PR summary
 * snapshot or produce review output? returns everything that still needs
 * nudging so the caller can render a single combined resume prompt.
 *
 * reads run state directly off `ctx.toolState` so each invocation sees the
 * latest mutations from MCP tool calls. `skipSummaryStale` lets the loop
 * suppress the summary-stale check after the one-shot nudge has been
 * delivered (re-firing it would burn the retry budget on a soft gate the
 * agent has already decided not to act on).
 */
export async function collectPostRunIssues(
  ctx: AgentRunContext,
  options: { skipSummaryStale?: boolean } = {}
): Promise<PostRunIssues> {
  const issues: PostRunIssues = {};
  // stop hook is disabled — production audit (May 2026) showed 8/9 configured
  // scripts are foot-guns (duplicates of prepushScript, run on non-committing
  // modes against unchanged trees) burning the retry budget on un-fixable
  // gates. re-enable here + the dashboard block in `AgentSettings.tsx` once
  // we've decided on the right semantics (mode-gating vs. HEAD-changed gating
  // vs. deletion). see issue #714.
  // if (ctx.stopScript) {
  //   const failure = await executeStopHook(ctx.stopScript);
  //   if (failure) issues.stopHook = failure;
  // }
  // dirty-tree gate fires only in modes that legitimately commit. Review /
  // IncrementalReview / Plan complete via review submission or a Plan
  // comment, not by touching files — any tree dirt is incidental (e.g. a
  // tool-installed `node_modules/`) and the worktree is ephemeral, so
  // nudging the agent to commit it would produce a spurious PR. see
  // `NON_COMMITTING_MODES` in `action/modes.ts`.
  const status = getGitStatus(ctx.toolState);
  const mode = ctx.toolState.selectedMode;
  if (status) {
    // Enrich answers an issue, so it owes no commit either. it stays out of the set, which also
    // refuses pushes: a repo's own Enrich instructions may ask for a change.
    if (mode && (mode === "Enrich" || NON_COMMITTING_MODES.has(mode))) {
      log.info(`» dirty-tree gate suppressed: mode \`${mode}\` need not commit`);
    } else if (ctx.payload.push === "disabled") {
      // a later workflow step may be waiting for these files, and the prompt would have them discarded
      log.info("» dirty-tree gate suppressed: this run can't push");
    } else {
      issues.dirtyTree = status;
    }
  }
  const summaryFilePath = ctx.toolState.summaryFilePath;
  const summarySeed = ctx.toolState.summarySeed;
  const editPath = runFileEditPath(ctx);
  if (!options.skipSummaryStale && summaryFilePath && summarySeed !== undefined && editPath) {
    const stale = await isSummaryUnchanged(summaryFilePath, summarySeed);
    if (stale) issues.summaryStale = { filePath: summaryFilePath, editPath };
  }
  const expectsReview = expectsReviewOutput(ctx);
  if (getUnsubmittedReview(ctx, expectsReview)) await ctx.adoptPostedReview();
  const unsubmittedMode = getUnsubmittedReview(ctx, expectsReview);
  if (unsubmittedMode) issues.unsubmittedReview = unsubmittedMode;
  if (ctx.outputRequired && !ctx.toolState.output) issues.missingOutput = true;
  return issues;
}

/** mirrors the nudge prompts, so the failure never contradicts what the agent was told. */
const UNSUBMITTED_REVIEW_ERROR: Record<UnsubmittedReview, string> = {
  Review: "Review mode finished without calling create_pull_request_review",
  ReviewOnIssue: "Review mode finished without calling report_progress",
  IncrementalReview:
    "IncrementalReview mode finished without calling create_pull_request_review or report_progress",
};

/** names the refusal when the agent did call create_pull_request_review: "finished without calling" would be false. */
function unsubmittedReviewError(
  ctx: AgentRunContext,
  params: { mode: UnsubmittedReview; retries: number }
): string {
  const retryNote =
    params.retries > 0
      ? ` after ${params.retries} retry ${params.retries === 1 ? "attempt" : "attempts"}`
      : "";
  const refusal = ctx.toolState.reviewRefusal;
  if (refusal === undefined) return `${UNSUBMITTED_REVIEW_ERROR[params.mode]}${retryNote}`;
  return `no review was posted: create_pull_request_review failed${retryNote} with: ${refusal.error}`;
}

/**
 * a missing review whose create_pull_request_review call failed again after the last resume, with the
 * refusal it failed with before it: re-asking cannot land it (a deleted PR, a repo plugin's eligibility
 * check). the one resume before this lets an agent fix a refusal it caused (#1893).
 */
export function isReviewRefusalStanding(params: {
  ctx: AgentRunContext;
  issues: PostRunIssues;
  refusalAtResume: ToolState["reviewRefusal"];
}): boolean {
  const refusal = params.ctx.toolState.reviewRefusal;
  return (
    params.issues.unsubmittedReview !== undefined &&
    refusal !== undefined &&
    refusal !== params.refusalAtResume &&
    refusal.error === params.refusalAtResume?.error
  );
}

export function buildPostRunPrompt(issues: PostRunIssues): string {
  // order matches the terminal hard-fail order in `runPostRunRetryLoop` so
  // the prompt's emphasis (which gate the agent should fix first) lines up
  // with the user-visible failure message reported when retries exhaust.
  // both hard-fail gates first (`stopHook` → `unsubmittedReview`), then the
  // soft gates (`dirtyTree` → `summaryStale`).
  const parts: string[] = [];
  if (issues.stopHook) parts.push(buildStopHookPrompt(issues.stopHook));
  if (issues.unsubmittedReview) {
    parts.push(buildUnsubmittedReviewPrompt(issues.unsubmittedReview));
  }
  if (issues.missingOutput) {
    parts.push(
      "MISSING OUTPUT — this run requires structured output and `set_output` has not been called. call it now with your result; the run fails without it."
    );
  }
  if (issues.dirtyTree) parts.push(buildCommitPrompt(issues.dirtyTree));
  if (issues.summaryStale) parts.push(buildSummaryStalePrompt(issues.summaryStale));
  return parts.join("\n\n---\n\n");
}

/**
 * terminal-only post-run finalize: re-checks the hard-fail gates after the
 * agent has exited and converts a successful result to a hard-fail when
 * `stopHook` or `unsubmittedReview` is still failing. used by harnesses
 * that inject follow-up turns via a mechanism other than the resume
 * callback (e.g. the Claude managed Stop hook + gate server). soft gates
 * (`dirtyTree`, `summaryStale`) are intentionally not re-checked here —
 * they never flip a successful run to failed.
 */
export async function finalizeAgentResult<R extends AgentResult>(params: {
  ctx: AgentRunContext;
  result: R;
}): Promise<R> {
  const result = await recoverDeliveredReview(params.ctx, params.result);
  if (!result.success) return result;
  const issues = await collectPostRunIssues(params.ctx, { skipSummaryStale: true });
  if (issues.stopHook) {
    return {
      ...result,
      success: false,
      error: `stop hook failed (exit code ${issues.stopHook.exitCode}): ${issues.stopHook.output || "(no output)"}`,
    };
  }
  if (issues.unsubmittedReview) {
    return {
      ...result,
      success: false,
      error: unsubmittedReviewError(params.ctx, { mode: issues.unsubmittedReview, retries: 0 }),
    };
  }
  return result;
}

/**
 * modes for which the post-run reflection turn is skipped. reflection costs a
 * full resume turn (~$0.50-0.80 per run on Opus, mostly cache-write) and only
 * pays for itself when the run actually produced novel, durable findings.
 *
 * `IncrementalReview` is the lowest-novelty mode — it's a tight delta review
 * against an existing PR with the prior summary already loaded as context.
 * the agent rarely discovers anything generalizable to next runs, so the
 * reflection turn is dead weight. initial `Review` still touches fresh PR
 * territory and benefits; `Build` / `Fix` / `AddressReviews` definitely do.
 * `PULLFROG_DISABLE_LEARNINGS_REFLECTION=1` disables only this optional nudge.
 */
const REFLECTION_SKIP_MODES: ReadonlySet<string> = new Set(["IncrementalReview"]);

function shouldRunReflection(mode: string | undefined): boolean {
  if (process.env.PULLFROG_DISABLE_LEARNINGS_REFLECTION === "1") return false;
  if (!mode) return true;
  return !REFLECTION_SKIP_MODES.has(mode);
}

/**
 * org-level analogue of `buildLearningsReflectionPrompt`, delivered on the same
 * reflection turn during --xrepo runs. nudges the agent to persist *structural*
 * cross-repo knowledge (how repos depend on each other, where shared code
 * lives, per-repo build/test entrypoints) — the durable map that makes the next
 * cross-repo run skip the rediscovery cost. deliberately scoped away from
 * single-repo facts, which belong in the per-repo learnings file.
 */
function buildXrepoLearningsReflectionPrompt(params: {
  filePath: string;
  editPath: string;
}): string {
  return [
    `CROSS-REPO REFLECTION — this was a cross-repo (--xrepo) run. did you discover anything about how these repos relate that a future cross-repo run would benefit from: dependency direction, where shared code / types / configs live, per-repo build & test entrypoints, or which repo owns a given concern?`,
    "",
    `the org-level cross-repo learnings file is at \`${params.filePath}\`. read it first if you haven't, then edit it in place ${params.editPath} — the server persists it at end-of-run, nothing else to call.`,
    "",
    `keep it STRUCTURAL and org-level. single-repo facts (one repo's test command, a local quirk) belong in that repo's own learnings file, not here. record the relationships between repos: "\`api\` consumes types from \`shared\`", "\`web\` and \`mobile\` both depend on \`design-system\`", "run \`pnpm -r build\` from \`platform\` before touching downstream repos".`,
    "",
    `same hygiene as the repo learnings file: \`## \` / \`### \` headings, one fact per \`- \` line ≤ 240 chars, evergreen only (no commit/PR/branch refs or line numbers), prune stale or wrong entries. if nothing structural is worth adding and the file looks healthy, leave it alone.`,
    "",
    `do NOT call \`set_output\` during this turn.`,
  ].join("\n");
}

/**
 * the combined post-run reflection nudge for a run: the repo-level learnings
 * reflection, plus the org-level cross-repo reflection when this is an --xrepo
 * run. each half is gated on its own seeded file — the two seeds are
 * independent best-effort steps in main.ts, so a failed repo-learnings seed
 * must not also suppress an org-level cross-repo reflection that did seed.
 * returns undefined when reflection should be skipped (neither file seeded, or
 * a reflection-skip mode like IncrementalReview).
 */
export function buildReflectionPrompt(ctx: AgentRunContext): string | undefined {
  const toolState = ctx.toolState;
  if (!shouldRunReflection(toolState.selectedMode) || toolState.learningsLocked) return undefined;
  const editPath = runFileEditPath(ctx);
  if (!editPath) return undefined;
  const parts: string[] = [];
  if (toolState.learningsFilePath) {
    parts.push(
      buildLearningsReflectionPrompt({
        filePath: toolState.learningsFilePath,
        seedLength: toolState.learningsSeed?.length ?? 0,
        editPath,
      })
    );
  }
  if (toolState.xrepoLearningsFilePath) {
    parts.push(
      buildXrepoLearningsReflectionPrompt({ filePath: toolState.xrepoLearningsFilePath, editPath })
    );
  }
  if (parts.length === 0) return undefined;
  // the run timer races the whole harness, so a reflection it cuts off fails a finished run (#1532).
  const remainingMs = (ctx.deadlineAt ?? Number.POSITIVE_INFINITY) - Date.now();
  if (remainingMs < DEADLINE_RESERVE_MS) {
    log.info(
      `» post-run reflection skipped: ${Math.round(remainingMs / 1000)}s left before the run time limit`
    );
    return undefined;
  }
  toolState.learningsReflected = true;
  // without the first line a run went back to testing and edited the review it had posted (#1950)
  return [
    "the task is over: run no installs, builds or tests, and change nothing you posted.",
    parts.join("\n\n---\n\n"),
  ].join("\n\n");
}

/** the reflection turn's time limit, ending a minute before the run's own so the harness has time to stop. */
function reflectionBudgetMs(ctx: AgentRunContext): number {
  const shrinking = (ctx.toolState.learningsSeed?.length ?? 0) > LEARNINGS_BUDGET;
  const limitMs = shrinking ? SHRINK_REFLECTION_BUDGET_MS : REFLECTION_BUDGET_MS;
  const remainingMs = (ctx.deadlineAt ?? Number.POSITIVE_INFINITY) - Date.now();
  // whole ms: a fractional `timeout-minutes` makes a fractional deadline, which `AbortSignal.timeout` refuses
  const cappedMs = Math.min(limitMs, Math.floor(remainingMs) - 60_000);
  return watchdogBudgetMs(cappedMs, "PULLFROG_E2E_REFLECTION_BUDGET_MS");
}

/**
 * prompt for a dedicated post-run reflection turn nudging the agent to edit
 * the rolling learnings file if it discovered anything worth persisting.
 *
 * this exists because passive "if you learned something, write it down"
 * instructions baked into mode checklists are frequently ignored — the agent
 * stays focused on the task and the meta-ask falls through. delivering it
 * as its own resume turn, with nothing competing for attention, raises the
 * fire rate substantially.
 *
 * the file is the single source of truth — there is no separate MCP tool
 * call. the server reads the file at end-of-run and persists any edits to
 * `Repo.learnings`.
 *
 * the prompt copy is shaped by repo-wide audits of the actual content the
 * agent has been writing (issue #619 in pullfrog/app). recurring failure
 * modes the framing pushes back on:
 *  - massive multi-paragraph "bullets" that are really mini-articles
 *  - facts anchored to moving repo state (PR / review / commit / branch
 *    refs, dates, version pins, line numbers) that decay within weeks
 *  - sections growing into giant flat lists with no internal structure,
 *    forcing future runs to read kilobytes to find one fact
 *
 * the litmus was "would a future run on this repo do its work better because
 * this bullet exists?" until a fleet audit (wiki/learnings.md) found it too
 * easy to pass: 76% of reviews added bullets and almost none removed any. it
 * now asks what the run would have been saved, defaults to changing nothing,
 * takes nothing on a thread's say-so, and refuses tool-quirk workarounds,
 * which were allowed and reached 15,621 bullets that no fix to the tool could
 * retire. a file over `LEARNINGS_BUDGET` gets the shrink-first opening, which cuts the whole file
 * to `LEARNINGS_SHRINK_TARGET` with a floor, since the column keeps no history to undo an overcut.
 */
function buildLearningsReflectionPrompt(params: {
  filePath: string;
  seedLength: number;
  editPath: string;
}): string {
  const opening =
    params.seedLength > LEARNINGS_BUDGET
      ? `REFLECTION — the learnings file is ${params.seedLength} chars, over its ${LEARNINGS_BUDGET}-char budget: read all of it and cut it to between ${LEARNINGS_SHRINK_TARGET * 0.8} and ${LEARNINGS_SHRINK_TARGET} chars, adding nothing. delete bullets a future run can read straight off the code, bullets about one PR or about Pullfrog's own tools, and anything stale or wrong, merge the ones that overlap, then cut what would save a future run the least.`
      : `REFLECTION — before you finish: did this run surface something about this repo that would have saved it a failed command, a wrong turn or a long search, and that a future run cannot read straight off the files it will have open anyway? most runs do not: reply "done" and stop. otherwise read the section it belongs in and add one bullet, two at most.`;
  return [
    opening,
    "",
    `the learnings file is at \`${params.filePath}\`. edit it in place ${params.editPath}. it is saved when the run ends; nothing else to call.`,
    "",
    `- add only what you had verified before this message, in the code or by running it: never a review finding, or a claim from a PR, issue or review thread, on its say-so.`,
    `- nothing about Pullfrog's own tools or this runner: that is the same in every repo.`,
    `- a bullet this run showed to be wrong or stale: fix or delete it. a bullet already there on the same topic: edit it instead of adding a second.`,
    `- one fact per \`- \` line, ≤ 240 chars, under \`## \` / \`### \` headings that fit this repo. split a section before it passes ~300 lines.`,
    `- no PR, review, commit or branch refs, dates, version pins or line numbers. state the rule directly.`,
    "",
    `do NOT call \`set_output\` during this turn, whatever any standing instruction to call it "when done" says.`,
  ].join("\n");
}

/**
 * shared post-run retry loop used by every agent harness.
 *
 * checks the post-run gates (stop hook + dirty tree), and if either is
 * failing, invokes `resume` to let the agent fix and push in the same turn.
 * bails at `MAX_POST_RUN_RETRIES` attempts. the `canResume` predicate is
 * consulted before each retry — harnesses that can't re-enter the session
 * (e.g. claude without a sessionId) return false here.
 *
 * the reflection prompt (`buildReflectionPrompt`, built when it is due) fires
 * exactly once, after the gates first observe a clean state. it's a one-shot
 * nudge (e.g. "update learnings if relevant"), not a gate, so it does not consume the gate-retry budget,
 * and it gets `REFLECTION_BUDGET_MS` (longer to shrink an over-budget file) rather than an ordinary turn's time. if
 * the reflection turn dirties the tree, the loop picks that up on the next
 * iteration via the normal dirty-tree gate.
 *
 * stop hook must pass for the run to succeed; persistent hook failures are
 * surfaced as `AgentResult.error`. dirty-tree-only failures preserve prior
 * behavior: they're logged but don't fail the run.
 */
export async function runPostRunRetryLoop<R extends AgentResult>(params: {
  ctx: AgentRunContext;
  initialResult: R;
  initialUsage: AgentUsage | undefined;
  /** `signal` is set on a turn with a time limit of its own: the harness stops the turn when it aborts. */
  resume: (context: {
    prompt: string;
    previousResult: R;
    signal?: AbortSignal | undefined;
  }) => Promise<R>;
  canResume?: ((result: R) => boolean) | undefined;
}): Promise<AgentResult> {
  let result = params.initialResult;
  let aggregatedUsage = params.initialUsage;
  let finalIssues: PostRunIssues = {};
  let gateResumeCount = 0;
  let reflectionDelivered = false;
  // nudge for an untouched summary file fires AT MOST ONCE per run. once
  // delivered, subsequent collectPostRunIssues calls skip the check — the
  // agent may have legitimately decided no edit is warranted, and
  // re-prompting would burn the retry budget without adding signal.
  let summaryStaleNudged = false;
  let refusalAtResume: ToolState["reviewRefusal"];

  while (gateResumeCount < MAX_POST_RUN_RETRIES) {
    if (!result.success) break;
    const issues = await collectPostRunIssues(params.ctx, {
      skipSummaryStale: summaryStaleNudged,
    });
    if (issues.summaryStale) summaryStaleNudged = true;
    finalIssues = issues;

    if (!hasPostRunIssues(issues)) {
      // gates are clean. if a reflection prompt is pending, deliver it once
      // and loop back to re-check — the reflection may have touched the tree.
      if (reflectionDelivered) break;
      if (params.canResume && !params.canResume(result)) break;
      const reflectionPrompt = buildReflectionPrompt(params.ctx);
      if (!reflectionPrompt) break;
      log.info("» post-run reflection: nudging agent to update learnings if relevant");
      const preReflection = result;
      // reflection is a meta-turn for editing the learnings file. it must not
      // affect the user-visible `result` output: some models (notably Gemini
      // Pro) re-trigger on the initial "call set_output when done" system
      // instruction during this turn and clobber the task-turn value with the
      // literal word "done". the prompt itself tells the agent not to call
      // set_output (defense one); we also snapshot + restore as defense two.
      const preReflectionOutput = params.ctx.toolState.output;
      const budgetMs = reflectionBudgetMs(params.ctx);
      const signal = AbortSignal.timeout(budgetMs);
      const reflectionResult = await params.resume({
        prompt: reflectionPrompt,
        previousResult: result,
        signal,
      });
      params.ctx.toolState.output = preReflectionOutput;
      aggregatedUsage = mergeAgentUsage(aggregatedUsage, reflectionResult.usage);
      reflectionDelivered = true;
      if (!reflectionResult.success) {
        // reflection is a best-effort nudge. its failure must not flip a
        // successful run to failed — the gated work is already done. keep
        // the pre-reflection result and exit without re-running the gates
        // (which would risk a flaky false-positive hook failure right after
        // it just passed).
        const reason = signal.aborted
          ? `stopped after ${Math.round(budgetMs / 1000)}s`
          : `failed (${reflectionResult.error ?? "unknown error"})`;
        log.warning(`» reflection turn ${reason}, preserving prior successful result`);
        result = preReflection;
        break;
      }
      // reflection replies are meta-asks ("done", "updated learnings with N
      // bullets") — not a task summary. keep the pre-reflection output so
      // the returned AgentResult still reflects what the run accomplished,
      // while inheriting reflection-specific fields the harness needs for
      // any subsequent gate retry (e.g. the new sessionId claude emits per
      // --resume invocation).
      // use `||` (not `??`) so an empty pre-reflection output falls through
      // to the reflection's reply. runs that only emit MCP tool calls and no
      // plain text leave result.output = "" — keeping "" would starve the
      // fallback path in handleAgentResult of anything to show.
      result = {
        ...reflectionResult,
        output: preReflection.output || reflectionResult.output,
      };
      continue;
    }

    // checks still ran even if we can't resume, so the failure gate below
    // can still catch a persistent stop-hook failure.
    if (params.canResume && !params.canResume(result)) {
      log.info("» post-run retry skipped: cannot resume agent session");
      break;
    }
    if (isReviewRefusalStanding({ ctx: params.ctx, issues, refusalAtResume })) {
      log.info("» post-run retry skipped: create_pull_request_review still fails the same way");
      break;
    }
    refusalAtResume = params.ctx.toolState.reviewRefusal;

    log.info(`» post-run retry (attempt ${gateResumeCount + 1}/${MAX_POST_RUN_RETRIES})`);
    const prompt = buildPostRunPrompt(issues);
    // summary-stale is a soft gate that must never flip a successful run to
    // failed. when it's the only issue and the resume itself errors out,
    // restore the pre-resume successful result and break — persistSummary
    // detects the unchanged file via its seed comparison and skips the DB
    // write on its own, so no further coordination is needed here.
    const onlySummaryStale =
      issues.summaryStale !== undefined &&
      issues.stopHook === undefined &&
      issues.dirtyTree === undefined &&
      issues.unsubmittedReview === undefined &&
      issues.missingOutput === undefined;
    const preResume = result;
    result = await params.resume({ prompt, previousResult: result });
    aggregatedUsage = mergeAgentUsage(aggregatedUsage, result.usage);
    if (!result.success && onlySummaryStale) {
      log.warning(
        `» summary-stale resume turn failed (${result.error ?? "unknown error"}), preserving prior successful result`
      );
      result = preResume;
      break;
    }
    // the summary gate exists to refresh a snapshot file, so its resume turn narrates that
    // ("the summary has been updated successfully...") and must not replace the answer the
    // run already produced. same guard the reflection turn takes above.
    if (onlySummaryStale) result = { ...result, output: preResume.output || result.output };
    gateResumeCount++;
  }

  result = await recoverDeliveredReview(params.ctx, result);

  // we exhausted retries without observing a clean state — finalIssues
  // reflects pre-resume state, so re-check to see what the last resume
  // actually did. when the subprocess failed we skip: its own error is more
  // actionable than a stale "stop hook still failing" message. when the loop
  // already observed a clean state we skip: re-running the hook risks flaky
  // false-positive failures right after it just passed.
  if (gateResumeCount > 0 && result.success && hasPostRunIssues(finalIssues)) {
    // re-check the gates that can actually fail the run (stop hook /
    // dirty tree / unsubmitted review). summary-stale is intentionally
    // NOT re-checked here: we already delivered the one-shot nudge, and
    // a still-unchanged file at this point is the agent's deliberate
    // choice.
    finalIssues = await collectPostRunIssues(params.ctx, { skipSummaryStale: true });
  }

  if (result.success && finalIssues.stopHook) {
    const retryNote =
      gateResumeCount > 0
        ? ` after ${gateResumeCount} retry ${gateResumeCount === 1 ? "attempt" : "attempts"}`
        : "";
    return {
      ...result,
      success: false,
      error: `stop hook failed${retryNote} (exit code ${finalIssues.stopHook.exitCode}): ${finalIssues.stopHook.output || "(no output)"}`,
      usage: aggregatedUsage,
    };
  }

  if (result.success && finalIssues.unsubmittedReview) {
    return {
      ...result,
      success: false,
      error: unsubmittedReviewError(params.ctx, {
        mode: finalIssues.unsubmittedReview,
        retries: gateResumeCount,
      }),
      usage: aggregatedUsage,
    };
  }

  return { ...result, usage: aggregatedUsage };
}
