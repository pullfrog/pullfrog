import * as yes from "yes";
import type { AgentUsage } from "../agents/shared.ts";
import type { ToolContext } from "../mcp/server.ts";
import { apiFetch } from "./apiFetch.ts";
import { log } from "./cli.ts";
import { isTransientNetworkError } from "./isTransientNetworkError.ts";
import { START_KEY } from "./runContext.ts";

/**
 * String-valued PATCH fields (all serialized identically on the wire):
 *  - artifact node IDs (`*NodeId`, `summarySnapshot`) — PATCHed incrementally
 *    by MCP tools as GitHub entities are created during the run.
 *  - `reviewedCommitSha` — the PR head a review covered, sent with `reviewNodeId`
 *    or `reviewSkipped`; the next re-review's delta starts there.
 *  - `reviewedBaseSha` — the base branch's tip at that head's checkout, sent with it, so the
 *    next delta can still find the base it was built on.
 *  - `model` — the resolved/effective model the run actually ran on (proxy spec
 *    for router/oss, post-fallback slug otherwise; NOT the configured
 *    `Repo.model` slug), PATCHed once at end-of-run so per-model cost analytics
 *    don't parse the audit-only `payload`.
 *  - `limitResetAt` — when the provider says the usage window this run failed
 *    on lifts, as an ISO string.
 *  - `modelSource` / `effortSource` — the workflow setting that decided the model
 *    (`env` for `PULLFROG_MODEL`, `input` for `model:`) or effort (`input`) over
 *    the console's, which the console warns about; absent when the console's won.
 * Keep in sync with `STRING_FIELDS` and `DATE_FIELDS` in `app/api/workflow-run/[runId]/route.ts`.
 * `succeeded` and the usage fields below are this start's own report: a custom
 * workflow can start the action several times in one run, and the server keeps
 * one row per start, keyed by `START_KEY`, and sums them onto the run.
 */
const STRING_KEYS = [
  "prNodeId",
  "issueNodeId",
  "reviewNodeId",
  "reviewedCommitSha",
  "reviewedBaseSha",
  "planCommentNodeId",
  "summarySnapshot",
  "model",
  "agent",
  "credential",
  "limitResetAt",
  "modelSource",
  "effortSource",
] as const;

/**
 * Number-valued usage fields — aggregated across all agent calls and PATCHed
 * once at end-of-run. Token counts are Int4 on the DB side (ample for any
 * realistic run); `costUsd` is a Decimal populated by provider-reported dollar
 * amounts. Keep in sync with `INT_FIELDS` + `DECIMAL_FIELDS` in the server route.
 */
const NUMBER_KEYS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "costUsd",
] as const;

/**
 * one-way flags, only ever sent as `true`. Keep in sync with `BOOLEAN_FIELDS` in the server route,
 * except `followUp`: no column, it asks the server to review a push it held while this review ran.
 */
const FLAG_KEYS = ["reviewSkipped", "usageLimited", "spendStopped", "followUp"] as const;

export type WorkflowRunPatch = Partial<Record<(typeof STRING_KEYS)[number], string | undefined>> &
  Partial<Record<(typeof NUMBER_KEYS)[number], number>> &
  Partial<Record<(typeof FLAG_KEYS)[number], true>> & { succeeded?: boolean };

/** PATCH workflow-run fields (Pullfrog JWT, not GitHub). a run that failed before its tool context exists reports through the three fields it does have. */
export async function patchWorkflowRunFields(
  ctx: Pick<ToolContext, "runId" | "apiToken" | "toolState">,
  fields: WorkflowRunPatch
): Promise<void> {
  if (ctx.runId === undefined || !ctx.apiToken) return;
  // a 404 means Pullfrog neither claimed a reservation for the run nor recorded it
  // as a custom run; both happen at setup — strictly before any PATCH — so neither
  // can change later in this run. see #1153.
  if (ctx.toolState.workflowRunUnclaimed) return;
  const body: Record<string, string | number | boolean> = {};
  for (const key of STRING_KEYS) {
    const value = fields[key];
    if (typeof value === "string" && value.length > 0) {
      body[key] = value;
    }
  }
  for (const key of NUMBER_KEYS) {
    const value = fields[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      body[key] = value;
    }
  }
  for (const key of FLAG_KEYS) {
    if (fields[key]) body[key] = true;
  }
  if (fields.succeeded !== undefined) body.succeeded = fields.succeeded;
  if (Object.keys(body).length === 0) return;
  body.startKey = START_KEY;
  const runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT);
  if (Number.isInteger(runAttempt) && runAttempt >= 1) body.runAttempt = runAttempt;
  try {
    await yes.mutation({
      run: async (patch: typeof body, opCtx: yes.Context) => {
        const response = await apiFetch({
          path: `/api/workflow-run/${ctx.runId}`,
          method: "PATCH",
          headers: {
            authorization: `Bearer ${ctx.apiToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(patch),
          signal: opCtx.signal,
        });
        if (response.status === 404) {
          // a run Pullfrog neither dispatched nor could record (see wiki/run-correlation.md), so
          // no annotation: the runner can't act on it, and the server logs each one.
          ctx.toolState.workflowRunUnclaimed = true;
          log.info(`» Pullfrog has no record of run ${ctx.runId}; skipping run metadata updates`);
          return;
        }
        if (!response.ok) throw new Error(`PATCH workflow-run: ${response.status}`);
      },
      // only retry transient network errors; explicit HTTP failures throw
      // a status-bearing message and should fail fast.
      retry: (error, attempt) =>
        isTransientNetworkError(error) ? yes.backoff([2000, 4000], attempt) : -1,
      timeout: 10_000,
      name: "patchWorkflowRunFields",
    })(body);
  } catch (error) {
    // not necessarily exhausted — an explicit HTTP status bails on the first
    // attempt via the predicate above, so say "failed" rather than implying
    // three attempts happened.
    log.warning(`patchWorkflowRunFields failed: ${error}`);
  }
}

/**
 * Postgres INTEGER / Prisma Int4 is signed 32-bit. Aggregated usage won't
 * realistically hit this in a single run (2.1B tokens ≈ $6000+ of input on
 * Claude Opus), but clamping here keeps the wire payload self-consistent:
 * the server rejects out-of-range INT fields individually, so without a
 * client-side clamp a single overflow would write a partial row where
 * some columns land and others silently don't.
 */
const INT4_MAX = 2_147_483_647;

function clampInt(value: number, field: (typeof NUMBER_KEYS)[number]): number {
  if (value > INT4_MAX) {
    log.warning(
      `aggregateUsage: ${field}=${value} exceeds INT4_MAX (${INT4_MAX}) — clamping so the rest of the usage row still persists.`
    );
    return INT4_MAX;
  }
  return value;
}

/**
 * Sum per-agent usage entries into a single WorkflowRunPatch payload.
 * Returns an empty object when there's nothing to report, which causes
 * `patchWorkflowRunFields` to no-op — safe to call unconditionally from
 * end-of-run paths. Zero-valued fields are dropped so the DB only stores
 * positive sums (and NULL means "not reported").
 *
 * Token sums are clamped to INT4_MAX to guarantee the payload the server
 * sees is always self-consistent across all numeric columns.
 */
export function aggregateUsage(entries: AgentUsage[]): WorkflowRunPatch {
  if (entries.length === 0) return {};

  const sum = entries.reduce(
    (acc, e) => ({
      inputTokens: acc.inputTokens + e.inputTokens,
      outputTokens: acc.outputTokens + e.outputTokens,
      cacheReadTokens: acc.cacheReadTokens + (e.cacheReadTokens ?? 0),
      cacheWriteTokens: acc.cacheWriteTokens + (e.cacheWriteTokens ?? 0),
      costUsd: acc.costUsd + (e.costUsd ?? 0),
    }),
    { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 }
  );

  const out: WorkflowRunPatch = {};
  if (sum.inputTokens > 0) out.inputTokens = clampInt(sum.inputTokens, "inputTokens");
  if (sum.outputTokens > 0) out.outputTokens = clampInt(sum.outputTokens, "outputTokens");
  if (sum.cacheReadTokens > 0)
    out.cacheReadTokens = clampInt(sum.cacheReadTokens, "cacheReadTokens");
  if (sum.cacheWriteTokens > 0)
    out.cacheWriteTokens = clampInt(sum.cacheWriteTokens, "cacheWriteTokens");
  if (sum.costUsd > 0) out.costUsd = sum.costUsd;
  return out;
}
