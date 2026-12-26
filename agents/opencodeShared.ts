// Shared helpers for the OpenCode agent harnesses (`./opencode.ts` v1 and
// `./opencode.ts` v2). Pure config / model-registry / install glue —
// nothing here touches the NDJSON event loop, which differs between v1 and v2.
//
// Once v1 is deleted post-burn-in this module collapses back into v2; until
// then it keeps both runners synchronized so a config drift can't make v1 a
// silently-broken fallback.

import {
  AZURE_CONTEXT_ENV,
  AZURE_MAX_OUTPUT_ENV,
  AZURE_PROVIDER,
  AZURE_USE_CHAT_COMPLETIONS_ENV,
  COPILOT_PROVIDER,
  getModelManagedCredentials,
  getModelProviderKey,
  getOpenCodeEnvVars,
  getProviderGatewayUrl,
  modelAliases,
  OPENAI_COMPATIBLE_PROVIDER,
  openAICompatibleEnv,
  PROVIDER_GATEWAY_HEADERS_ENV,
} from "../models.ts";
import { log } from "../utils/cli.ts";
import { installFromNpmTarball } from "../utils/install.ts";
import { readCustomHeaders } from "../utils/normalizeEnv.ts";
import { getAuthorizedModels, getByokModels } from "../utils/openCodeModels.ts";
import { getDevDependencyVersion } from "../utils/version.ts";
import { opencodeGeneration } from "./opencodeGeneration.ts";
import { REVIEWER_AGENT_NAME, REVIEWER_DESCRIPTION, REVIEWER_SYSTEM_PROMPT } from "./reviewer.ts";
import {
  SEVERITY_RATER_DESCRIPTION,
  SEVERITY_RATER_NAME,
  SEVERITY_RATER_PROMPT,
} from "./severityRater.ts";
import { deriveSubagentModels } from "./subagentModels.ts";

// ── config ─────────────────────────────────────────────────────────────────────

export type OpenCodeConfig = {
  mcp?: Record<string, unknown>;
  permission?: Record<string, unknown>;
  provider?: Record<string, unknown>;
  agent?: Record<string, unknown>;
  experimental?: Record<string, unknown>;
  model?: string;
  enabled_providers?: string[];
  [key: string]: unknown;
};

interface OpenAICompatibleProviderEntry {
  npm: string;
  name: string;
  options: {
    baseURL: string | undefined;
    apiKey: string | undefined;
    headers: Record<string, string>;
  };
  models: Record<string, { name: string; limit: ModelLimit; modalities: Modalities | undefined }>;
}

interface Modalities {
  input: string[];
  output: string[];
}

interface ModelLimit {
  context: number;
  output: number;
}

/** azure needs no `npm` — opencode's native provider supplies it. */
interface AzureProviderEntry {
  /** `baseURL` is keyless auth's gateway, unset (and dropped by JSON) otherwise. */
  options: { useCompletionUrls: boolean; baseURL: string | undefined };
  models: Record<string, { name: string; limit: ModelLimit }>;
}

/**
 * Per-model token limits for the injected provider. opencode carries no models.dev
 * metadata for a user-supplied endpoint, so an absent `limit` defaults to
 * `{context: 0, output: 0}` (`provider/provider.ts`) and that zero costs two
 * things: `maxOutputTokens` falls back to `OUTPUT_TOKEN_MAX` and sends
 * `max_tokens: 32000` — rejected by any model with a smaller completion cap
 * (gpt-4o-mini: "max_tokens is too large: 32000. This model supports at most
 * 16384") — and `isOverflow` short-circuits on `limit.context === 0`
 * (`session/overflow.ts`), silently disabling auto-compaction for the whole run.
 *
 * Both env vars are therefore required by `validateOpenAICompatibleSetup`, which
 * runs before the agent and rejects non-numeric values, so they parse here.
 */
function openAICompatibleLimit(set: string | undefined): ModelLimit {
  const env = openAICompatibleEnv(set);
  return { context: Number(process.env[env.context]), output: Number(process.env[env.maxOutput]) };
}

/**
 * What the endpoint's model takes as input, declared only when `IMAGE_INPUT` is set. Unset keeps
 * each generation's own default for a config model: V2 assumes images and V1 assumes text only.
 * Declaring `["text"]` is what makes V2 tell the agent it can't read a screenshot instead of
 * sending it to a text-only endpoint, which rejects the whole turn (pullfrog/app#1706).
 */
function openAICompatibleModalities(set: string | undefined): Modalities | undefined {
  const value = process.env[openAICompatibleEnv(set).imageInput]?.trim().toLowerCase();
  if (value !== "true" && value !== "false") return undefined;
  return { input: value === "true" ? ["text", "image"] : ["text"], output: ["text"] };
}

/**
 * OpenAI-compatible provider block for OPENCODE_CONFIG_CONTENT. opencode has no
 * native provider for an arbitrary gateway, so inject one via
 * `@ai-sdk/openai-compatible` when the run targets `openai-compatible/<model>`;
 * `{}` otherwise so the caller can spread it unconditionally. base URL + key are
 * guaranteed present by `validateOpenAICompatibleSetup`.
 */
export function openAICompatibleProvider(
  model: string | undefined,
  /** a named endpoint whose own variables to read; the run's endpoint is always the bare ones */
  set?: string
): Record<string, OpenAICompatibleProviderEntry> {
  const prefix = `${OPENAI_COMPATIBLE_PROVIDER}/`;
  if (!model?.startsWith(prefix)) return {};
  const modelId = model.slice(prefix.length);
  const env = openAICompatibleEnv(set);
  return {
    [OPENAI_COMPATIBLE_PROVIDER]: {
      npm: "@ai-sdk/openai-compatible",
      name: "OpenAI-compatible",
      options: {
        // trailing slash would double up against opencode's `/chat/completions` join
        baseURL: process.env[env.baseUrl]?.replace(/\/$/, ""),
        apiKey: process.env[env.apiKey],
        headers: readCustomHeaders(env.headers),
      },
      models: {
        [modelId]: {
          name: modelId,
          limit: openAICompatibleLimit(set),
          modalities: openAICompatibleModalities(set),
        },
      },
    },
  };
}

/** what a strict endpoint can refuse in a request, and the id suffix of the model without it */
const REFUSED_SUFFIX = { reasoning: "~no-reasoning-replay", images: "~text-only" };
export type Refused = keyof typeof REFUSED_SUFFIX;

export function openAICompatibleTwinID(modelID: string, dropped: Set<Refused>): string {
  const suffixes = (["reasoning", "images"] as const).filter((refused) => dropped.has(refused));
  return modelID + suffixes.map((refused) => REFUSED_SUFFIX[refused]).join("");
}

/**
 * Copies of the run's model that leave out what a strict endpoint refuses, for the session to switch
 * to on that refusal. They are native V2 config because the V1 shape cannot carry `compatibility`.
 * - `reasoning`: the empty `reasoning_content` V2 replays on every earlier assistant message of a
 *   model whose id names DeepSeek, which DeepSeek's own API requires (#1929).
 * - `images`: V2 assumes a config model reads them. For a text-only one it replaces every image in
 *   the session with a note, the refused one included (#1899).
 */
export function openAICompatibleTwins(model: string | undefined) {
  const prefix = `${OPENAI_COMPATIBLE_PROVIDER}/`;
  if (!model?.startsWith(prefix)) return undefined;
  const modelID = model.slice(prefix.length);
  const modalities = openAICompatibleModalities(undefined);
  const drops: Refused[][] = [["reasoning"], ["images"], ["reasoning", "images"]];
  const models = drops.map((refused) => {
    const dropped = new Set(refused);
    const twin = {
      modelID,
      name: modelID,
      limit: openAICompatibleLimit(undefined),
      capabilities: dropped.has("images") ? { input: ["text"], output: ["text"] } : modalities,
      compatibility: dropped.has("reasoning") ? { requireReasoning: false } : undefined,
    };
    return [openAICompatibleTwinID(modelID, dropped), twin] as const;
  });
  return { [OPENAI_COMPATIBLE_PROVIDER]: { models: Object.fromEntries(models) } };
}

/**
 * What each opencode SDK joins onto `options.baseURL`, reconciled against the
 * env var's own convention. `@ai-sdk/anthropic` posts to `${baseURL}/messages`,
 * but `ANTHROPIC_BASE_URL` is a bare host — claude-code and Anthropic's SDKs
 * append `/v1/messages` themselves — so the `/v1` has to be restored here or
 * the gateway answers 404 (measured 2026-09-11). `@ai-sdk/openai` posts to
 * `${baseURL}/responses`, which the `/v1`-inclusive `OPENAI_BASE_URL`
 * convention already satisfies.
 */
const OPENCODE_GATEWAY_PATH: Record<string, string> = { anthropic: "/v1" };

/**
 * Whether a run can reach Zen or Go, whose free tier 403s a tool list without native bash. with
 * no model opencode picks one itself; a set one is limited to its provider by `enabled_providers`.
 */
export function reachesOpenCodeGateway(model: string | undefined): boolean {
  return !model || model.startsWith("opencode/") || model.startsWith("opencode-go/");
}

/**
 * Customer-gateway block for OPENCODE_CONFIG_CONTENT. opencode resolves a
 * provider's endpoint as `options.baseURL ?? model.api.url` (`getSDK`), and
 * models.dev declares no base-URL env var for any provider we catalog — so a
 * config override is the ONLY lever that re-points one. Unlike
 * `openAICompatibleProvider` this declares no `npm` and no models: the native
 * provider and its catalog metadata (including token limits) stay exactly as
 * they are, and only the host changes. `{}` when unset so the caller can spread
 * it unconditionally.
 *
 * `anthropic/*` normally never reaches here — `resolveAgent` routes it to
 * claude-code, which reads ANTHROPIC_BASE_URL natively — but keying off the
 * resolved specifier rather than the harness means it still holds on the paths
 * that do send a Claude model through opencode (`PULLFROG_AGENT=opencode`).
 */
export function providerGatewayOverride(
  model: string | undefined
): Record<string, { options: { baseURL: string; headers: Record<string, string> } }> {
  const gatewayUrl = getProviderGatewayUrl(model);
  const key = model && getModelProviderKey(model);
  if (!model || !gatewayUrl || !key) return {};
  // keyed by opencode's provider id, which for Kimi Code is not the registry's
  const provider = model.slice(0, model.indexOf("/"));
  const baseURL = `${gatewayUrl}${OPENCODE_GATEWAY_PATH[provider] ?? ""}`;
  const headers = readCustomHeaders(PROVIDER_GATEWAY_HEADERS_ENV[key]);
  return { [provider]: { options: { baseURL, headers } } };
}

/**
 * Azure model block for OPENCODE_CONFIG_CONTENT. Unlike openai-compatible this
 * does NOT declare a provider — opencode has a native `azure` one and the env
 * loop already enables it. What it declares is the MODEL, because opencode
 * resolves `azure/<deployment>` by looking the id up in the provider's catalog
 * (`Provider.getModel` → `provider.models[modelID]`) and throws
 * `ProviderModelNotFoundError` when it misses. A deployment name is chosen by
 * whoever created the deployment, so it is absent from that catalog unless it
 * happens to match a models.dev azure id — measured against opencode-ai@1.18.5:
 * `azure/prod-reasoning` throws, and the same run with this block resolves and
 * reaches the network. The limits come from env for the same reason
 * openai-compatible's do; `validateAzureSetup` guarantees they parse.
 */
export function azureProvider(model: string | undefined): Record<string, AzureProviderEntry> {
  const prefix = `${AZURE_PROVIDER}/`;
  if (!model?.startsWith(prefix)) return {};
  const deployment = model.slice(prefix.length);
  // opencode calls `sdk.responses(modelID)` unless `useCompletionUrls` is set, so
  // a deployment serving a pre-Responses model (gpt-4, gpt-35-turbo) needs this
  // to speak the dialect Azure will actually answer.
  return {
    [AZURE_PROVIDER]: {
      // always sent: opencode reads it as `Boolean(options?.useCompletionUrls)`,
      // so `false` and absent are the same, and the deep merge keeps the native
      // loader's `resourceName` either way.
      options: {
        useCompletionUrls: process.env[AZURE_USE_CHAT_COMPLETIONS_ENV]?.trim() === "true",
        baseURL: process.env.AZURE_BASE_URL,
      },
      models: {
        [deployment]: {
          name: deployment,
          limit: {
            context: Number(process.env[AZURE_CONTEXT_ENV]),
            output: Number(process.env[AZURE_MAX_OUTPUT_ENV]),
          },
        },
      },
    },
  };
}

// OpenRouter sub-providers that serve Kimi K2 WITHOUT Moonshot's Enforcer
// (schema-constrained decoding), so they silently drop optional tool-call
// params after the reasoning phase (SGLang #12932). ignoring them keeps Kimi
// on a good route (Fireworks, Novita, etc.). needs upkeep as OpenRouter's
// roster shifts. see wiki/review-approval.md.
const KIMI_ENFORCERLESS_PROVIDERS = ["siliconflow", "together"];

export type OpenRouterDataCollection = "allow" | "deny";

/**
 * OpenRouter's request-level `provider.data_collection` decides whether hosts
 * that retain or train on prompts may serve a run. The account-wide privacy
 * setting is only a ceiling a request can tighten, so the policy rides on the
 * run instead: OSS-funded runs `allow` (public code on headless runs — and the
 * cheapest V4.1 Flash host, DeepSeek's own, is a training host), Router runs
 * `deny` (a customer's private code never reaches one; every catalog target
 * was still served under `deny` on 2026-09-11), and a BYOK OpenRouter key gets
 * no preference — the customer's own account decides. see wiki/muse-spark.md.
 */
export function openRouterDataCollection(ctx: {
  payload: { proxyModel?: string | undefined };
  toolState: { oss?: boolean | undefined };
}): OpenRouterDataCollection | undefined {
  if (!ctx.payload.proxyModel) return undefined;
  return ctx.toolState.oss ? "allow" : "deny";
}

function dataCollectionPreference(policy: OpenRouterDataCollection | undefined): {
  data_collection?: OpenRouterDataCollection;
} {
  if (!policy) return {};
  return { data_collection: policy };
}

/**
 * The `provider.openrouter` config block: the run's data policy as `extraBody`
 * (the SDK merges it into every request), plus the per-model `options` that
 * carry OpenRouter's `provider` routing object where a model needs its own —
 * Kimi K2 pinned away from the Enforcer-less providers, and the Muse Spark
 * contributor tier opened to data collection whatever the run's policy, since
 * Meta training on the traffic is what that tier is. Sourced from the model
 * registry so an alias/route change in `action/models.ts` flows through.
 *
 * Wiring: the per-model `options` object merges into the request options
 * (opencode `session/llm/request.ts` `mergeOptions(base, model.options)`),
 * gets wrapped under `providerOptions.openrouter` (`provider/transform.ts`
 * `sdkKey("@openrouter/ai-sdk-provider") === "openrouter"`), and the OpenRouter
 * AI-SDK provider spreads everything under `providerOptions.openrouter` into the
 * request body LAST — after `extraBody` — so a per-model `provider` object
 * replaces the run-level one wholesale. that is why the Kimi entry restates
 * the run's `data_collection` beside its `ignore` list.
 */
export function openRouterProvider(policy: OpenRouterDataCollection | undefined): {
  options?: { extraBody: { provider: { data_collection: OpenRouterDataCollection } } };
  models: Record<string, { options: { provider: object } }>;
} {
  const models: Record<string, { options: { provider: object } }> = {};
  for (const alias of modelAliases) {
    const id = alias.openRouterResolve?.replace(/^openrouter\//, "");
    if (!id) continue;
    if (id.endsWith("-contributor")) {
      models[id] = { options: { provider: { data_collection: "allow" } } };
    }
    if (id.includes("kimi")) {
      const provider = { ...dataCollectionPreference(policy), ignore: KIMI_ENFORCERLESS_PROVIDERS };
      models[id] = { options: { provider } };
    }
  }
  if (!policy) return { models };
  return { options: { extraBody: { provider: { data_collection: policy } } }, models };
}

/**
 * opencode V2's built-in MiniMax provider declares no variants for M4 or M3.1 Flash, so the
 * catalog rung is dropped (`sessionModel` in opencode2.ts) and the run gets no effort. declaring
 * the ladder here restores it; each variant becomes the request's `output_config.effort`. no
 * MiniMax provider has a gateway entry, so `providerGatewayOverride` never replaces this block.
 */
export function minimaxEffortVariants(
  model: string | undefined
): Record<string, { models: Record<string, { variants: Record<string, { effort: string }> }> }> {
  const alias = modelAliases.find((a) => !a.fallback && a.resolve === model);
  if (!model || !alias?.effort || !alias.provider.startsWith("minimax")) return {};
  const slash = model.indexOf("/");
  const variants = Object.fromEntries(alias.effort.map((rung) => [rung, { effort: rung }]));
  return { [model.slice(0, slash)]: { models: { [model.slice(slash + 1)]: { variants } } } };
}

/**
 * Read-only `reviewfrog` subagent for lens-based review. Non-mutative +
 * non-recursive — enforced by the system prompt in reviewer.ts.
 *
 * Per-subagent `model:` override is driven by the registry in
 * `action/models.ts` via each alias's `subagentModel` field. Currently wired:
 * Anthropic opus → sonnet, OpenAI gpt-sol-pro → gpt-sol and gpt-sol → gpt-terra, Google
 * gemini-pro → gemini-flash. Other providers inherit (no override).
 *
 * `severityfrog` joins it on runs the `severity-check` rollout drew, on the orchestrator's model.
 */
export function buildReviewerAgentConfig(
  orchestratorModel: string | undefined,
  severityCheck: boolean
): Record<string, unknown> {
  const overrides = deriveSubagentModels(orchestratorModel);
  const rater = {
    description: SEVERITY_RATER_DESCRIPTION,
    mode: "subagent",
    prompt: SEVERITY_RATER_PROMPT,
  };
  return {
    [REVIEWER_AGENT_NAME]: {
      description: REVIEWER_DESCRIPTION,
      mode: "subagent",
      prompt: REVIEWER_SYSTEM_PROMPT,
      ...(overrides.reviewer !== undefined ? { model: overrides.reviewer } : {}),
    },
    ...(severityCheck ? { [SEVERITY_RATER_NAME]: rater } : {}),
  };
}

// ── install ────────────────────────────────────────────────────────────────────

/**
 * Install the run's OpenCode generation from its npm tarball and return the path
 * to the executable: `opencode-ai` for V1, `@opencode/cli` for V2. Both ship the
 * platform binary as `bin/opencode.exe` for every OS via their postinstall.
 */
export async function installOpencodeCli(): Promise<string> {
  const v2 = opencodeGeneration() === 2;
  const packageName = v2 ? "@opencode/cli" : "opencode-ai";
  return await installFromNpmTarball({
    packageName,
    version: getDevDependencyVersion(packageName),
    executablePath: "bin/opencode.exe",
    installDependencies: true,
    // V2's musl packages declare no `libc`, so npm would fetch all four x64 Linux builds, 458 MB
    binaryFromPostinstall: v2,
  });
}

// ── model auto-select fallback ──────────────────────────────────────────────────
//
// steps 1–2 of model resolution (PULLFROG_MODEL env, slug resolution) happen
// in resolveModel() in utils/agent.ts before the agent runs. this is step 3:
// auto-select using the authorized model set captured in main.ts via
// `opencode models` introspection.

// the console picker is locked for Router accounts without a payment method —
// exactly the accounts that land here once their wallet runs dry.
const AUTO_SELECT_WARNING =
  "select a model explicitly in the Pullfrog console (https://pullfrog.com/console) to avoid this — " +
  "if the picker is locked, this run had no Pullfrog Router funding: add a card or top up your credit.";

export function autoSelectModel(): string | undefined {
  const authorized = getAuthorizedModels();
  // skip hidden aliases (internal subagent-tier targets like opencode/gpt-5.4)
  // and fallback aliases (deprecated or temporarily unavailable — they must
  // resolve through to their replacement, never run as-is). mirrors the
  // selectable-list filter (`!a.fallback && !a.hidden`) in
  // components/ModelSelector.tsx and action/commands/init.ts.
  // `opencode models` lists a provider's catalog whether or not the run holds
  // that provider's credential, so `authorized` alone is not "servable": a
  // preferred OpenCode Zen alias won auto-select on repos with 43 working
  // OpenRouter models and then died at session start with `No provider
  // available` (#1077). require the credential too — a model with no declared
  // env var stays eligible, so this only excludes candidates we can already
  // see we cannot serve.
  // `routing` joins the filter because a routing alias resolves to a bare
  // `bedrock`/`vertex`/`azure` sentinel only resolveModel can expand, and Copilot because
  // only the copilot harness can run it.
  const selectable = modelAliases.filter(
    (a) => !a.hidden && !a.fallback && !a.routing && a.provider !== COPILOT_PROVIDER
  );
  const servable = selectable.filter((a) => {
    // `getOpenCodeEnvVars`, not `getModelEnvVars`: a Claude subscription token
    // is an Anthropic credential but not one OPENCODE can present, so counting
    // it here pinned `anthropic/claude-opus-5` on subscription-only accounts
    // and handed it to a harness that dies on `Model not found`.
    const envVars = getOpenCodeEnvVars(a.resolve);
    if (envVars.length === 0 || envVars.some((name) => process.env[name])) return true;
    // a subscription's models reach this diff only through opencode's own plugin, which filters
    // the provider down to what a subscription can serve, so a listed one is servable (#1640).
    return (
      getByokModels().has(a.resolve) &&
      getModelManagedCredentials(a.resolve).some((name) => process.env[name])
    );
  });
  const pick = (list: typeof servable) => list.find((a) => a.preferred) ?? list[0];
  // a catalog hit is the better evidence, but `opencode models` can exit 0 having printed
  // only an alphabetical PREFIX of its catalog (wiki/opencode-catalog-trust.md), so an
  // absent alias is not proof we cannot serve it — same rescue validateAgentApiKey applies.
  // no empty-catalog arm is needed: validateAgentApiKey throws on an empty `authorized`
  // before the agent starts, and a proxyModel run short-circuits before reaching here.
  const match = pick(servable.filter((a) => authorized.has(a.resolve))) ?? pick(servable);
  if (match) {
    log.info(
      `» model: ${match.resolve} (auto-selected${match.preferred ? " — preferred" : ""} curated match)`
    );
    log.warning(`» model auto-selected. ${AUTO_SELECT_WARNING}`);
    return match.resolve;
  }
  log.info(
    `» opencode has ${authorized.size} models but none match curated aliases and none hold a credential — letting OpenCode auto-select: ${[...authorized].join(", ")}`
  );

  log.warning(`» no model resolved. letting OpenCode auto-select. ${AUTO_SELECT_WARNING}`);
  return undefined;
}
