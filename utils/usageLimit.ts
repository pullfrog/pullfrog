import type { ToolContext } from "../mcp/server.ts";
import { stripProviderPrefix } from "../models.ts";
import type { ToolState } from "../toolState.ts";
import { CredentialPoolRefusedError, subscriptionLimits } from "./apiKeys.ts";
import { log } from "./cli.ts";
import { patchWorkflowRunFields } from "./patchWorkflowRunFields.ts";
import { chatgptPlanRefusal, statedReset } from "./providerErrors.ts";
import { isRouterSpendFailure, isUsageLimitFailure } from "./runErrorRenderer.ts";
import { subscriptionFor, subscriptionNameSchema } from "./subscriptionCredentials.ts";
import { probeSubscription } from "./subscriptionProbe.ts";

type ReportCtx = Pick<ToolContext, "runId" | "apiToken" | "toolState" | "payload">;

/**
 * Tell Pullfrog what stopped this run when it was nothing about the change: the Router balance its
 * account allows, or a usage window that lifts on its own, with when the provider says it lifts.
 * The server sends no failure email over a usage window, and re-runs a review once it has reset.
 * see wiki/limit-retry.md.
 */
export async function reportRunStop(ctx: ReportCtx, error: unknown): Promise<void> {
  const spent = isRouterSpendFailure({
    errorMessage: error instanceof Error ? error.message : String(error),
    routerActive: !!ctx.payload.proxyModel,
    trial: ctx.toolState.modelClamped?.reason === "trial",
    oss: ctx.toolState.oss === true,
  });
  if (spent) {
    log.info("» the run spent the Router balance its account allows");
    ctx.toolState.spendStopped = true;
    await patchWorkflowRunFields(ctx, { spendStopped: true });
    return;
  }
  const resets = await usageLimitResets(ctx, error);
  if (!resets) return;
  const known = resets.flatMap((reset) => (reset ? [reset.getTime()] : []));
  const resetAt = known.length ? new Date(Math.min(...known)).toISOString() : undefined;
  log.info(`» the run hit a usage limit${resetAt ? ` that resets at ${resetAt}` : ""}`);
  ctx.toolState.usageLimited = true;
  await patchWorkflowRunFields(ctx, { usageLimited: true, limitResetAt: resetAt });
}

/** null unless the run died on a usage limit; else when each window it hit resets, if the provider says. */
async function usageLimitResets(ctx: ReportCtx, error: unknown) {
  if (error instanceof CredentialPoolRefusedError) {
    const resets = subscriptionLimits(error.refused).map((limit) => limit.resetAt);
    return resets.length ? resets : null;
  }
  const errorMessage = error instanceof Error ? error.message : String(error);
  const agentDiagnostic = ctx.toolState.agentDiagnostic;
  const skippedLimit = ctx.toolState.skippedLimit;
  if (!isUsageLimitFailure({ errorMessage, agentDiagnostic, skippedLimit })) return null;
  if (chatgptPlanRefusal(errorMessage)) return [skippedLimit?.resetAt];
  // claude-code reports the window that refused it, which its preflight can pass (#1766)
  const reported = ctx.toolState.limitResetAt ?? statedReset(errorMessage);
  return [reported ?? (await probeReset(ctx.toolState))];
}

/** when neither the agent nor the message gives a reset time, ask the subscription, as the pool does at startup. */
async function probeReset(toolState: ToolState): Promise<Date | undefined> {
  if (!toolState.model) return undefined;
  const name = subscriptionNameSchema.safeParse(subscriptionFor(toolState.model)?.env);
  const value = name.success ? process.env[name.data] : undefined;
  if (!name.success || !value) return undefined;
  if (toolState.credential !== "subscription") return undefined;
  const model = stripProviderPrefix(toolState.model);
  const verdict = await probeSubscription({ name: name.data, value, model });
  if (verdict.status === "exhausted") return verdict.resetAt;
  log.info(`» ${name.data} probed ${verdict.status} after the agent hit its limit`);
  return undefined;
}
