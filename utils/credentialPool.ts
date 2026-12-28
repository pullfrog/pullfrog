import * as yes from "yes";
import { autoSelectModel } from "../agents/opencodeShared.ts";
import type { ShellPermission } from "../external.ts";
import {
  CLAUDE_CODE_ONLY_CREDENTIALS,
  COPILOT_PROVIDER,
  getModelEnvVars,
  getModelProvider,
  getProviderGatewayUrl,
  modelAliases,
  resolveCliModel,
  stripProviderPrefix,
} from "../models.ts";
import type { ToolState } from "../toolState.ts";
import { resolveAgent } from "./agent.ts";
import { apiFetch } from "./apiFetch.ts";
import {
  buildSecretsUnavailableError,
  CredentialPoolRefusedError,
  type RefusedCredential,
  subscriptionLimits,
} from "./apiKeys.ts";
import { log } from "./cli.ts";
import {
  canInstallSubscription,
  clearInstalledSubscription,
  installCodexAuth,
  installXaiAuth,
} from "./codexHome.ts";
import { sanitizeSecret } from "./normalizeEnv.ts";
import { authorizeModel } from "./openCodeModels.ts";
import type { RunContextData } from "./runContextData.ts";
import { maskSecret, saveSecretState } from "./secretCommands.ts";
import {
  type CredentialAccess,
  type CredentialCandidate,
  credentialReportReplySchema,
  credentialTurnSchema,
  poolCredentialNames,
  selectedCredentialSchema,
  subscriptionNameSchema,
} from "./subscriptionCredentials.ts";
import { type ProbeVerdict, probeInference, probeSubscription } from "./subscriptionProbe.ts";

const receipts: Record<string, string> = {};
const workflowCredentials: Record<string, string> = {};
/** the credential the run pays with, once selection has picked one. */
let activated: string | undefined;

function saveReceipts() {
  for (const receipt of Object.values(receipts)) maskSecret(receipt);
  saveSecretState("credential_receipts", JSON.stringify(receipts));
}

const select = yes.mutation({
  run: async (
    input: { access: CredentialAccess; candidate: CredentialCandidate },
    ctx: yes.Context
  ) => {
    const response = await apiFetch({
      path: "/api/runtime/credentials",
      method: "POST",
      headers: {
        authorization: `Bearer ${input.access.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: input.candidate.id }),
      signal: ctx.signal,
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(buildSecretsUnavailableError(), { cause: response.status });
    return selectedCredentialSchema.parse(await response.json());
  },
  retry: (error, attempt) =>
    error instanceof Error &&
    typeof error.cause === "number" &&
    error.cause >= 400 &&
    error.cause < 500
      ? -1
      : yes.backoff([250, 1000], attempt),
  timeout: 35_000,
});

function subscriptionForModel(model: string) {
  if (!model.includes("/")) return null;
  const provider = getModelProvider(model);
  return provider === "anthropic"
    ? "CLAUDE_CODE_OAUTH_TOKEN"
    : provider === "openai"
      ? "CODEX_AUTH_JSON"
      : provider === "xai"
        ? "GROK_AUTH_JSON"
        : null;
}

/**
 * load one subscription per provider for model discovery; keep the pool unflattened. runs
 * after the account secrets are injected: `injected` names the ones that came from storage,
 * so everything else set here is a workflow credential.
 */
export async function initializeCredentialPool(input: {
  ctx: RunContextData;
  slug: string | undefined;
  injected: string[];
  /** subscriptions keyless auth displaced: loading one back would outrank it. */
  exclude: string[];
}) {
  const access = input.ctx.credentialAccess;
  if (!access) return;
  const model = discoveryModel(input.slug);
  maskSecret(access.token);
  for (const name of poolCredentialNames) {
    const value = process.env[name];
    if (value && !input.injected.includes(name)) workflowCredentials[name] = value;
  }
  for (const name of subscriptionNameSchema.options) {
    if (model && subscriptionForModel(model) !== name) continue;
    if (workflowCredentials[name] || input.exclude.includes(name)) continue;
    const candidate = access.candidates.find((item) => item.name === name);
    if (!candidate) continue;
    const selected = await select({ access, candidate }).catch(() => {
      log.warning(`» could not load ${name} for model discovery; selection will retry if needed`);
      return null;
    });
    if (!selected) continue;
    const value = sanitizeSecret(name, selected.value);
    if (!value) continue;
    process.env[name] = value;
    receipts[name] = selected.receipt;
  }
  saveReceipts();
}

/**
 * the configured model, for choosing which subscription to load. unlike `resolveModel` it
 * never reads a routing slug's env var, so a missing one throws later inside main's error
 * rendering rather than here: a routing slug resolves to its bare sentinel and loads nothing.
 */
function discoveryModel(slug: string | undefined) {
  const value = process.env.PULLFROG_MODEL?.trim() || slug?.trim();
  if (!value) return undefined;
  return resolveCliModel(value) ?? (value.includes("/") ? value : undefined);
}

/** the provider each single-vendor harness runs, whose preferred alias stands in for an unset model. */
const POOL_PROVIDERS = { claude: "anthropic", codex: "openai", copilot: COPILOT_PROVIDER } as const;

export function resolvePoolModel(input: { codexAgent: boolean; shell: ShellPermission }) {
  const agent = resolveAgent({
    model: undefined,
    proxyModel: undefined,
    codexAgent: input.codexAgent,
    shell: input.shell,
  });
  if (agent.name === "opencode") return autoSelectModel();
  const provider = POOL_PROVIDERS[agent.name];
  return modelAliases.find(
    (alias) =>
      alias.provider === provider &&
      alias.preferred &&
      !alias.hidden &&
      !alias.fallback &&
      !alias.routing
  )?.resolve;
}

export async function selectConfiguredCredential(input: {
  ctx: RunContextData;
  toolState: ToolState;
  model: string | undefined;
}) {
  const access = input.ctx.credentialAccess;
  const model = input.model;
  if (!access || !model?.includes("/") || getProviderGatewayUrl(model)) return false;
  const subscription = subscriptionForModel(model);
  const names = getModelEnvVars(model).filter(
    (name) => name !== subscription && poolCredentialNames.includes(name)
  );
  if (subscription) names.unshift(subscription);
  // a subscription this runner cannot install would displace a working API key, then fail as no key.
  // so would a Claude one under PULLFROG_AGENT=opencode, which reads only ANTHROPIC_API_KEY
  const opencodePinned = process.env.PULLFROG_AGENT?.trim() === "opencode";
  const presentable = (name: string) =>
    canInstallSubscription(name) &&
    !(opencodePinned && CLAUDE_CODE_ONLY_CREDENTIALS.includes(name));
  const candidates = access.candidates.filter(
    (candidate) => names.includes(candidate.name) && presentable(candidate.name)
  );
  // nothing stored to choose between: the workflow credential runs exactly as it did before pools
  if (!candidates.length) return false;
  // a subscription pays before any API key, whatever its scope: claude.ts has always stripped
  // the key once the subscription passes its preflight. the sort is stable, so the workflow
  // still leads within each group.
  const options = [
    ...names
      .filter((name) => workflowCredentials[name] && presentable(name))
      .map((name) => ({ name, candidate: undefined })),
    ...candidates.map((candidate) => ({ name: candidate.name, candidate })),
  ].sort((a, b) => Number(b.name === subscription) - Number(a.name === subscription));
  const refused: RefusedCredential[] = [];
  // the stored subscriptions of one scope share its runs; anything else is tried on its own
  const groups = Map.groupBy(options, (option) =>
    option.candidate && option.name === subscription ? sharingScope(option.candidate) : option
  );
  for (const group of groups.values()) {
    const loading = group.map(async (option) =>
      option.candidate
        ? loadStored({ access, candidate: option.candidate, model })
        : probed({
            name: option.name,
            value: workflowCredentials[option.name],
            receipt: undefined,
            candidate: undefined,
            model,
          })
    );
    const result = await pick({ access, loading });
    for (const entry of result.loaded) {
      if (usable(entry.verdict)) continue;
      const source = entry.candidate?.source ?? "workflow";
      refused.push({ name: entry.name, source, verdict: entry.verdict, unsendable: !entry.value });
      log.info(`» ${entry.name} from ${describeSource(source)} is ${entry.verdict.status}`);
    }
    const selected = result.picked;
    if (!selected) continue;
    const verdict = selected.verdict;
    if (selected.receipt) await reportVerdict({ receipt: selected.receipt, verdict });
    input.toolState.skippedLimit = subscriptionLimits(refused)[0];
    activate({ names, ...selected });
    if (selected.candidate) {
      const from = describeSource(selected.candidate.source);
      const left = percentLeft(verdict);
      const quota = left === undefined ? verdict.status : `${left}% left`;
      log.info(
        `» selected ${selected.name} from ${from} (${quota}, ${result.loaded.length} connected)`
      );
    }
    return true;
  }
  throw new CredentialPoolRefusedError({
    model,
    refused,
    owner: input.ctx.repo.owner,
    name: input.ctx.repo.name,
  });
}

const describeSource = (source: RefusedCredential["source"]) =>
  source === "workflow" ? "the workflow" : `${source} scope`;

/** a personal subscription shared with the account is one of the account's. */
const sharingScope = (candidate: CredentialCandidate) =>
  candidate.source === "repo" ? "repo" : "account";

const percentLeft = (verdict: ProbeVerdict) =>
  verdict.status === "usable" ? verdict.percentLeft : undefined;

type Loaded = { verdict: ProbeVerdict; name: string } & (
  | { receipt: string; candidate: CredentialCandidate }
  | { receipt: undefined; candidate: undefined }
);

/** a group's credentials and the one the run pays with. one that fails to load matters only when none works. */
async function pick<T extends Loaded>(input: {
  access: CredentialAccess;
  loading: Promise<T | null>[];
}) {
  const settled = await Promise.allSettled(input.loading);
  const loaded = settled.flatMap((result) =>
    result.status === "fulfilled" && result.value ? [result.value] : []
  );
  const picked = await pickUsable({ access: input.access, loaded });
  const failed = settled.find((result) => result.status === "rejected");
  if (!picked && failed) throw failed.reason;
  return { loaded, picked };
}

/**
 * the usable credential with the most quota left, or the next in turn when the account asked for
 * turns or the provider reports no quota, as Grok doesn't. the others are reported as read, not as
 * in use.
 */
async function pickUsable<T extends Loaded>(input: { access: CredentialAccess; loaded: T[] }) {
  const working = input.loaded.flatMap((entry) =>
    usable(entry.verdict) ? [{ ...entry, verdict: entry.verdict }] : []
  );
  const first = working[0];
  if (!first || working.length === 1) return first;
  const left = (entry: (typeof working)[number]) => percentLeft(entry.verdict) ?? -1;
  const turns =
    input.access.roundRobin?.includes(first.name) || working.every((entry) => left(entry) < 0);
  const next = turns
    ? await takeTurn({ ...input, ids: working.flatMap((entry) => entry.candidate?.id ?? []) })
    : undefined;
  const picked = turns
    ? (working.find((entry) => entry.candidate?.id === next) ?? first)
    : working.reduce((best, entry) => (left(entry) > left(best) ? entry : best));
  await Promise.all(
    working.map(
      (entry) =>
        entry !== picked &&
        entry.receipt &&
        reportVerdict({ receipt: entry.receipt, verdict: entry.verdict, picked: false })
    )
  );
  return picked;
}

/** the server hands out turns, so runs that start together still get different subscriptions. */
async function takeTurn(input: { access: CredentialAccess; ids: string[] }) {
  const response = await apiFetch({
    path: "/api/runtime/credentials/turn",
    method: "POST",
    headers: {
      authorization: `Bearer ${input.access.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ ids: input.ids }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  const turn = credentialTurnSchema.safeParse(await response?.json().catch(() => null)).data;
  if (!turn) log.warning("» could not take a turn; using the most recently connected subscription");
  return turn?.id;
}

const UNSENDABLE = {
  status: "rejected",
  detail: "holds a character that cannot be sent in an HTTP header",
} satisfies ProbeVerdict;

/**
 * load one stored credential and ask its provider about it, reporting a refusal at once. the server
 * answers a refused access token by refreshing it, and the credential then gets one more try. the
 * caller reports a usable one, and only if the run goes on to use it.
 */
async function loadStored(input: {
  access: CredentialAccess;
  candidate: CredentialCandidate;
  model: string;
}) {
  const load = async () => {
    const selected = await select(input);
    return selected && probed({ ...selected, candidate: input.candidate, model: input.model });
  };
  const first = await load();
  if (!first || usable(first.verdict) || !(await reportVerdict(first))) return first;
  log.info(`» ${first.name} was refused, so Pullfrog refreshed it; trying it again`);
  const second = await load();
  if (second && !usable(second.verdict)) await reportVerdict(second);
  return second;
}

/** a value no header can carry would throw out of the probe and lose every verdict before it (#1621) */
async function probed<T extends { name: string; value: string; model: string }>(input: T) {
  const value = sanitizeSecret(input.name, input.value);
  return { ...input, value, verdict: value ? await probe({ ...input, value }) : UNSENDABLE };
}

/**
 * a stored credential for a side call (`ask_model`), loaded without activating it and chosen as
 * startup selection chooses. never call it for a name the run already holds — selecting a
 * subscription again can rotate the chain it is using.
 */
export async function loadStoredCredential(input: {
  access: CredentialAccess;
  name: string;
  model: string;
}) {
  const candidates = input.access.candidates.filter((item) => item.name === input.name);
  const candidate = candidates[0];
  if (!candidate) return null;
  if (subscriptionNameSchema.safeParse(input.name).success) {
    const refused = [];
    for (const group of Map.groupBy(candidates, sharingScope).values()) {
      const loading = group.map((item) => loadStored({ ...input, candidate: item }));
      const result = await pick({ access: input.access, loading });
      if (result.picked) return result.picked;
      refused.push(...result.loaded);
    }
    return refused[0] ?? null;
  }
  // an API key has no quota endpoint, so probing one here would only bill a request
  const selected = await select({ access: input.access, candidate });
  return selected && { value: sanitizeSecret(input.name, selected.value), verdict: undefined };
}

/**
 * a stored subscription in the run's env that the run does not pay with: an older single sign-in, or
 * one loaded for model discovery. selecting it again rotates nothing the run is using.
 */
export function isIdleSubscription(access: CredentialAccess, name: string) {
  return (
    subscriptionNameSchema.safeParse(name).success &&
    name !== activated &&
    !workflowCredentials[name] &&
    access.candidates.some((candidate) => candidate.name === name)
  );
}

async function probe(input: { name: string; value: string; model: string }) {
  const subscription = subscriptionNameSchema.safeParse(input.name);
  const model = stripProviderPrefix(input.model);
  return subscription.success
    ? probeSubscription({ name: subscription.data, value: input.value, model })
    : probeInference({ ...input, model });
}

function usable(
  verdict: ProbeVerdict
): verdict is Extract<ProbeVerdict, { status: "usable" | "unknown" }> {
  return verdict.status !== "rejected" && verdict.status !== "exhausted";
}

/**
 * best-effort and bounded: a slow or failed report never fails the run. true when the server has
 * replaced the refused token; it asks the provider for a new one first, so a refusal waits longer.
 */
async function reportVerdict(input: {
  receipt: string;
  verdict: ProbeVerdict;
  /** false for a usable credential the run read but does not use. */
  picked?: boolean;
}) {
  const response = await apiFetch({
    path: "/api/runtime/credentials/status",
    method: "POST",
    headers: { authorization: `Bearer ${input.receipt}`, "content-type": "application/json" },
    body: JSON.stringify({ ...input.verdict, picked: input.picked }),
    signal: AbortSignal.timeout(input.verdict.status === "rejected" ? 25_000 : 5_000),
  }).catch(() => log.debug("» could not record a credential verdict"));
  const body: unknown = await response?.json().catch(() => null);
  return credentialReportReplySchema.safeParse(body).data?.refreshed === true;
}

function activate(input: {
  names: string[];
  name: string;
  value: string | null;
  receipt: string | undefined;
  model: string;
}) {
  for (const name of input.names) {
    delete process.env[name];
    delete receipts[name];
    if (name === "CODEX_AUTH_JSON" || name === "GROK_AUTH_JSON") clearInstalledSubscription(name);
  }
  if (!input.value) throw new Error("configured credential was empty");
  process.env[input.name] = input.value;
  activated = input.name;
  if (input.receipt) receipts[input.name] = input.receipt;
  installCodexAuth();
  installXaiAuth();
  saveReceipts();
  authorizeModel(input.model);
}
