/**
 * Startup log formatting for the resolver pipeline. Computes the
 * "model / effort / agent / push / shell / timeout" block that main.ts prints
 * after resolving the agent + model + payload.
 */

import type { AgentId } from "../external.ts";
import type { ToolState } from "../toolState.ts";
import { log } from "./cli.ts";
import { resolveFastMode } from "./fastMode.ts";
import { type ResolvedPayload, resolveModelSource } from "./payload.ts";
import { resolveRunEffort } from "./runEffort.ts";
import { TIMEOUT_DISABLED } from "./time.ts";
import type { JobLimit } from "./workflow.ts";

function resolveTimeoutForLog(timeout: string | undefined): string {
  if (!timeout) return "1h (default)";
  if (timeout === TIMEOUT_DISABLED) return "none (disabled)";
  return timeout;
}

function resolveJobLimitForLog(jobLimit: JobLimit | undefined): string {
  if (!jobLimit) return "";
  const left = Math.max(0, Math.round((jobLimit.at - Date.now()) / 60_000));
  return `; ${jobLimit.scope} timeout-minutes: ${jobLimit.minutes} (${left}m left)`;
}

function resolveModelForLog(ctx: {
  payload: ResolvedPayload;
  resolvedModel: string | undefined;
}): string {
  const source = resolveModelSource(ctx.payload);
  if (source === "env")
    return `${process.env.PULLFROG_MODEL?.trim()} (override via PULLFROG_MODEL)`;
  if (source === "input") return `${ctx.resolvedModel ?? ctx.payload.model} (workflow model input)`;
  if (ctx.payload.proxyModel) return `${ctx.payload.proxyModel} (proxy)`;
  if (ctx.resolvedModel && ctx.payload.model && ctx.payload.model !== ctx.resolvedModel) {
    return `${ctx.resolvedModel} (resolved from ${ctx.payload.model})`;
  }
  if (ctx.resolvedModel) return ctx.resolvedModel;
  if (ctx.payload.model) return `${ctx.payload.model} (unresolved)`;
  return "auto";
}

/**
 * a run must never silently pay for a level that didn't apply, so surface the
 * level the harness actually sends and say so when it isn't the one requested.
 * "no effort control" and "model we don't recognize" are distinct causes and
 * read very differently to whoever pastes this line into a support thread.
 */
function resolveEffortForLog(ctx: {
  payload: ResolvedPayload;
  resolvedModel: string | undefined;
  agentId: AgentId;
}): string {
  const effort = resolveRunEffort(ctx);
  // this block prints before the agent starts, so an auto-select run has no
  // model yet — the harness prints the real rung once it picks one.
  if (!ctx.resolvedModel && !ctx.payload.proxyModel) return "pending — model not chosen yet";
  // likewise the opencode server, whose declared variants stand in for a ladder.
  if (effort.declarable && ctx.agentId === "opencode") {
    return "pending — reading the variants opencode declares";
  }
  if (!effort.alias) return "not applied — model not recognized";
  if (!effort.rung) return "n/a (model has no effort control)";
  if (ctx.payload.effortFromInput) return `${effort.rung} (workflow effort input)`;
  return effort.configured ? effort.rung : `${effort.rung} (default)`;
}

/** `--fast` asks for more than most models have, so say when it did nothing and why. */
function resolveFastForLog(ctx: Parameters<typeof logRunStartup>[0]): string {
  const model = ctx.payload.proxyModel ?? ctx.resolvedModel;
  if (!model && ctx.agentId === "opencode") return "pending — model not chosen yet";
  const mode = resolveFastMode({ ...ctx, model });
  if (mode === "unsupported") return "not applied — only OpenAI's GPT models have a fast tier";
  if (mode === "opencode-v1") return "not applied — OpenCode V1 can't ask OpenAI for it";
  if (mode === "funded") return "not applied — Pullfrog pays for this run's model";
  return mode;
}

function resolveAgentForLog(ctx: { agentId: AgentId; resolvedModel: string | undefined }): string {
  const envAgent = process.env.PULLFROG_AGENT?.trim();
  if (envAgent && envAgent === ctx.agentId) {
    return `${ctx.agentId} (override via PULLFROG_AGENT)`;
  }
  if (ctx.agentId === "claude" && ctx.resolvedModel) {
    return `${ctx.agentId} (auto-selected for ${ctx.resolvedModel})`;
  }
  return ctx.agentId;
}

/**
 * Emit the startup block ("» model / effort / agent / push / shell / timeout")
 * after the agent and model are resolved. Single side-effect; no return.
 */
export function logRunStartup(ctx: {
  payload: ResolvedPayload;
  toolState: ToolState;
  resolvedModel: string | undefined;
  agentId: AgentId;
  jobLimit: JobLimit | undefined;
}): void {
  log.info(
    `» model:   ${resolveModelForLog({ payload: ctx.payload, resolvedModel: ctx.resolvedModel })}`
  );
  log.info(`» effort:  ${resolveEffortForLog(ctx)}`);
  if (ctx.payload.fast) log.info(`» fast:    ${resolveFastForLog(ctx)}`);
  const routing = ctx.payload.routing;
  if (routing) {
    log.info(
      `» routed:  ${routing.tier} (${routing.source}: stakes ${routing.stakes}, workload ${routing.workload}) — ${routing.rationale}`
    );
  }
  log.info(`» agent:   ${resolveAgentForLog(ctx)}`);
  log.info(`» push:    ${ctx.payload.push}`);
  log.info(`» shell:   ${ctx.payload.shell}`);
  if (ctx.payload.severityCheck) log.info("» severity check: on (rollout severity-check)");
  log.info(
    `» timeout: ${resolveTimeoutForLog(ctx.payload.timeout)}${resolveJobLimitForLog(ctx.jobLimit)}`
  );
}
