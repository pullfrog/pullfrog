/**
 * `--fast`: OpenAI's priority tier, about 1.4x the text speed for at least twice the price. shared by
 * the harnesses and the startup log so they can't disagree. see wiki/codex-agent.md.
 */

import { opencodeGeneration } from "../agents/opencodeGeneration.ts";
import type { AgentId } from "../external.ts";
import type { ToolState } from "../toolState.ts";
import type { ResolvedPayload } from "./payload.ts";

/** the models OpenAI and OpenRouter serve on that tier. */
const FAST_MODEL = /^(openrouter\/)?openai\/gpt-\d/;

export function resolveFastMode(ctx: {
  payload: ResolvedPayload;
  toolState: ToolState;
  agentId: AgentId;
  /** the specifier that runs. codex may have none, where it runs its own newest GPT. */
  model: string | undefined;
}): "on" | "off" | "unsupported" | "opencode-v1" | "funded" {
  if (!ctx.payload.fast) return "off";
  if (ctx.agentId !== "codex") {
    if (!ctx.model || !FAST_MODEL.test(ctx.model)) return "unsupported";
    // V1's OpenAI SDK drops the tier from any model newer than itself, every GPT-6 among them
    if (ctx.model.startsWith("openai/") && opencodeGeneration() === 1) return "opencode-v1";
  }
  // Pullfrog pays for this run's tokens, so it stays on the standard tier
  const funded = ctx.toolState.oss || ctx.toolState.modelClamped?.reason === "trial";
  return ctx.payload.proxyModel && funded ? "funded" : "on";
}
