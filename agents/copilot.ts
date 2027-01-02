/**
 * Copilot agent — harness around GitHub's Copilot CLI (`copilot -p --output-format json`).
 *
 * Security model, mirroring the other three harnesses (see wiki/copilot-agent.md):
 * - a `-p` run denies every tool call that no rule allows, so the boundary is the rule set this
 *   file passes: native shell only on `shell: enabled`, native writes everywhere but `.git`, no
 *   memory, our MCP server and the repo's own servers allowed by name. deny rules win over
 *   every allow, including Copilot's auto-approval of commands it reads as read-only.
 * - native file tools reach only the checkout and the notes dir: `--disallow-temp-dir` drops the
 *   system temp dir, which holds this run's tmpdir and its agent-bin, configs and secret dirs.
 * - the checkout is never trusted (no `--trust-folder`), so the repo's own MCP servers, hooks and
 *   `.github/copilot/settings.json` never load. the repo's MCP servers are read here once, from the
 *   default branch, before any PR is checked out, exactly as codex's `repoMcpApprovals` does.
 * - subagents (`task` and its kin) are removed from the model's tool list: the mutating-MCP-tool
 *   gate the claude and opencode harnesses enforce on subagents has no Copilot equivalent.
 * - built-in MCP servers (github-mcp-server, githubiq) are off: they would act on GitHub with the
 *   Copilot token, outside the MCP tools whose authority checks we own.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pullfrogMcpName } from "../external.ts";
import {
  COPILOT_PROVIDER,
  COPILOT_TOKEN_ENV,
  getModelProvider,
  stripProviderPrefix,
} from "../models.ts";
import { AGENT_ACTIVITY_TIMEOUT_MS, getIdleMs, markActivity } from "../utils/activity.ts";
import { log } from "../utils/cli.ts";
import { installFromNpmTarball } from "../utils/install.ts";
import { notesDir } from "../utils/learnings.ts";
import { LOCAL_TOKEN_ENV } from "../utils/localAuth.ts";
import { copilotModelRefusal } from "../utils/providerErrors.ts";
import { resolveRunEffort } from "../utils/runEffort.ts";
import { filterEnv, proxyEnv } from "../utils/secrets.ts";
import { installBundledSkills } from "../utils/skills.ts";
import {
  DEFAULT_MAX_RETAINED_BYTES,
  SPAWN_ACTIVITY_TIMEOUT_CODE,
  SpawnTimeoutError,
  spawn,
  TailBuffer,
} from "../utils/subprocess.ts";
import { ThinkingTimer } from "../utils/timer.ts";
import { getJobToken } from "../utils/token.ts";
import { getDevDependencyVersion } from "../utils/version.ts";
import { isMusl } from "./cliInstalls.ts";
import { runPostRunRetryLoop } from "./postRun.ts";
import {
  type AgentResult,
  type AgentRunContext,
  type AgentToolErrorEvent,
  type AgentToolUseEvent,
  type AgentUsage,
  agent,
  logTokenTable,
  MAX_STDERR_LINES,
} from "./shared.ts";

/** `<platform>-<arch>` of the platform package, which names glibc and musl Linux apart. */
function copilotTarget(): string {
  const platform = isMusl() ? "linuxmusl" : process.platform;
  return `${platform}-${process.arch}`;
}

/**
 * Install the Copilot CLI and return its native binary, not the `npm-loader.js` that fronts it:
 * spawning the loader means spawning `node`, which inherits a toolchain's `NODE_OPTIONS` preload.
 */
async function installCopilotCli(): Promise<string> {
  return await installFromNpmTarball({
    packageName: `@github/copilot-${copilotTarget()}`,
    version: getDevDependencyVersion("@github/copilot"),
    executablePath: process.platform === "win32" ? "copilot.exe" : "copilot",
  });
}

// ── events ─────────────────────────────────────────────────────────────────────

/**
 * The JSONL events this harness reads, a subset of `SessionEvent` in `@github/copilot-sdk`'s
 * `dist/generated/session-events.d.ts` (the CLI's own schema). Everything else is ignored, so a
 * new event type costs nothing. `result` is the CLI's last line, outside the session schema.
 */
type CopilotEvent =
  | { type: "session.start"; data: { sessionId: string } }
  | { type: "session.resume"; data: { sessionId?: string } }
  | { type: "session.auto_mode_resolved"; data: { chosenModel: string } }
  | { type: "assistant.message"; data: { content: string; parentToolCallId?: string } }
  | { type: "assistant.reasoning"; data: { content: string } }
  | {
      type: "tool.execution_start";
      data: {
        toolCallId: string;
        toolName: string;
        arguments?: unknown;
        mcpServerName?: string;
        mcpToolName?: string;
      };
    }
  | {
      type: "tool.execution_complete";
      data: {
        toolCallId: string;
        success: boolean;
        result?: { content?: string };
        error?: { message: string };
      };
    }
  | { type: "session.error"; data: { message: string; errorType?: string; statusCode?: number } }
  | { type: "session.warning"; data: { message: string } }
  | { type: "result"; sessionId: string; exitCode: number };

const HANDLED_EVENTS: ReadonlySet<string> = new Set<CopilotEvent["type"]>([
  "session.start",
  "session.resume",
  "session.auto_mode_resolved",
  "assistant.message",
  "assistant.reasoning",
  "tool.execution_start",
  "tool.execution_complete",
  "session.error",
  "session.warning",
  "result",
]);

function parseEvent(line: string): CopilotEvent | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    log.debug(`» non-JSON stdout line: ${line.substring(0, 200)}`);
    return undefined;
  }
  if (typeof value !== "object" || value === null || !("type" in value)) return undefined;
  if (typeof value.type !== "string" || !HANDLED_EVENTS.has(value.type)) return undefined;
  // the CLI's own schema, narrowed to the types above by the check just made
  return value as CopilotEvent;
}

/** 10^9 nano AI units make an AI credit, and GitHub bills an AI credit at $0.01. */
const USD_PER_NANO_AIU = 0.01 / 1e9;

/**
 * What `--usage-output-file` writes when the CLI exits, a subset of the SDK's shutdown metrics.
 * usage comes from here rather than the stream: `assistant.usage` is an ephemeral event, and a
 * `-p` run on Actions printed none of them.
 */
type CopilotUsageFile = {
  totalNanoAiu?: number;
  modelMetrics: Record<
    string,
    {
      requests: { count?: number };
      usage: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
      };
    }
  >;
};

/** a session's running totals, summed over models. a resumed session's file includes earlier runs. */
type UsageTotals = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  requests: number;
  nanoAiu: number;
};

const NO_USAGE: UsageTotals = {
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  requests: 0,
  nanoAiu: 0,
};

/** undefined when the CLI died before writing the file, which leaves the session's totals where they were. */
function readUsageTotals(path: string): UsageTotals | undefined {
  if (!existsSync(path)) return undefined;
  // the CLI's own schema, as documented in `copilot --help`
  const file = JSON.parse(readFileSync(path, "utf8")) as CopilotUsageFile;
  const totals = { ...NO_USAGE, nanoAiu: file.totalNanoAiu ?? 0 };
  for (const metric of Object.values(file.modelMetrics)) {
    totals.input += metric.usage.inputTokens;
    totals.cacheRead += metric.usage.cacheReadTokens;
    totals.cacheWrite += metric.usage.cacheWriteTokens;
    totals.output += metric.usage.outputTokens;
    totals.requests += metric.requests.count ?? 0;
  }
  return totals;
}

/** this invocation's share of the session totals. Copilot's `inputTokens` already counts the cache. */
function usageSince(params: { totals: UsageTotals; prior: UsageTotals }): AgentUsage | undefined {
  const input = params.totals.input - params.prior.input;
  const cacheRead = params.totals.cacheRead - params.prior.cacheRead;
  const cacheWrite = params.totals.cacheWrite - params.prior.cacheWrite;
  const output = params.totals.output - params.prior.output;
  const nanoAiu = params.totals.nanoAiu - params.prior.nanoAiu;
  if (input === 0 && output === 0) return undefined;
  const costUsd = nanoAiu > 0 ? nanoAiu * USD_PER_NANO_AIU : undefined;
  logTokenTable({ input: input - cacheRead - cacheWrite, cacheRead, cacheWrite, output, costUsd });
  return {
    agent: "copilot",
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead || undefined,
    cacheWriteTokens: cacheWrite || undefined,
    costUsd,
  };
}

// ── config ─────────────────────────────────────────────────────────────────────

/**
 * Tools removed from the model's list. Subagents first (see the file header); `ask_user` has
 * nobody to answer; image generation and memory reach past the run.
 */
const COPILOT_EXCLUDED_TOOLS = [
  "task",
  "list_agents",
  "read_agent",
  "write_agent",
  "search_code_subagent",
  "store_memory",
  "vote_memory",
  "image_generation",
  "ask_user",
];

/**
 * Native writes to any `.git` surface are code execution the moment our MCP git tools run git
 * outside the sandbox (hooks, filters, `core.hooksPath`), so they are denied as in
 * `nativeFsDenies.ts`. A relative rule matches trailing path components, so these cover nested
 * gitfiles and gitdirs too.
 */
const COPILOT_GIT_DENY_RULES = ["write(.git)", "write(.git/**)", "read(.git/config)"];

type McpServers = Record<string, unknown>;

/**
 * The repo's own MCP servers, from `.mcp.json` or else `.github/mcp.json`, the files Copilot itself
 * reads. It skips them in an untrusted checkout, so they are passed back explicitly. THIS RUNS ONCE
 * AT HARNESS START, before any PR is checked out, so the servers are the default branch's: the
 * repo owner's choice, never a fork author's. Never re-read it mid-run.
 */
function readRepoMcpServers(repoDir: string): McpServers {
  const path = [".mcp.json", join(".github", "mcp.json")]
    .map((file) => join(repoDir, file))
    .find((file) => existsSync(file));
  if (!path) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    log.warning(`» ignoring ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || !("mcpServers" in parsed)) return {};
  const servers = parsed.mcpServers;
  if (typeof servers !== "object" || servers === null) return {};
  return Object.fromEntries(
    Object.entries(servers).filter((entry) => entry[0] !== pullfrogMcpName)
  );
}

/** `--additional-mcp-config` with our server last, so a repo server of the same name can't replace it. */
function writeMcpConfig(ctx: AgentRunContext, repoServers: McpServers): string {
  const path = join(ctx.tmpdir, "copilot-mcp.json");
  const config = {
    mcpServers: {
      ...repoServers,
      // loaded up front: deferred tools sit behind a tool search, which the model skipped on
      // claude-code and called our tools without their schemas (see `alwaysLoad` in claude.ts)
      // the token stays in the CLI's env, since this file sits in tmpdir where the shell can read
      // it. Copilot leaves a `${VAR}` listed in `--secret-env-vars` unexpanded, so it can't go there
      [pullfrogMcpName]: {
        type: "http",
        url: ctx.mcpServerUrl,
        headers: { Authorization: `Bearer \${${LOCAL_TOKEN_ENV}}` },
        tools: ["*"],
        deferTools: "never",
      },
    },
  };
  writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
  return path;
}

/** user settings, which an untrusted checkout cannot override. */
function writeCopilotSettings(copilotHome: string): void {
  const settings = {
    autoUpdate: false,
    includeCoAuthoredBy: false,
    imageGeneration: false,
    toolSearch: false,
  };
  writeFileSync(join(copilotHome, "settings.json"), JSON.stringify(settings), { mode: 0o600 });
}

/**
 * The bundled skills, in `$COPILOT_HOME/skills`. The repo's own skills
 * (`.github/skills`, `.agents/skills`, `.claude/skills`) Copilot reads itself.
 */
function installCopilotSkills(ctx: AgentRunContext, copilotHome: string): void {
  const home = join(ctx.tmpdir, "copilot-skills");
  const skillsDir = join(home, ".agents", "skills");
  installBundledSkills({ home });
  const link = join(copilotHome, "skills");
  rmSync(link, { recursive: true, force: true });
  symlinkSync(skillsDir, link, "junction");
}

/**
 * the bare Copilot model id to pin. a run with none gets `auto`, since with no `--model` the CLI
 * starts on a default of its own that a plan or policy can leave out.
 */
function resolveCopilotModel(ctx: AgentRunContext): string {
  const specifier = ctx.resolvedModel;
  if (!specifier) return "auto";
  try {
    if (getModelProvider(specifier) === COPILOT_PROVIDER) return stripProviderPrefix(specifier);
  } catch {
    // unparseable specifier — treat it the same as a foreign one.
  }
  log.warning(`» ${specifier} isn't a Copilot model — letting Copilot pick one instead`);
  return "auto";
}

/** levels `--reasoning-effort` accepts, from the pinned CLI's `--help`. REVALIDATE ON EVERY BUMP. */
const COPILOT_EFFORTS: readonly string[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function buildArgs(params: {
  ctx: AgentRunContext;
  mcpConfigPath: string;
  repoServers: string[];
  model: string;
  effortRung: string | undefined;
}): string[] {
  const shellEnabled = params.ctx.payload.shell === "enabled";
  const allow = [
    pullfrogMcpName,
    ...params.repoServers,
    "write",
    ...(shellEnabled ? ["shell"] : []),
  ];
  const deny = [...COPILOT_GIT_DENY_RULES, "memory", ...(shellEnabled ? [] : ["shell"])];
  return [
    "--output-format",
    "json",
    "--no-auto-update",
    "--no-ask-user",
    "--disable-builtin-mcps",
    "--disallow-temp-dir",
    "--allow-all-urls",
    "--add-dir",
    notesDir(params.ctx.tmpdir),
    "--additional-mcp-config",
    `@${params.mcpConfigPath}`,
    `--excluded-tools=${COPILOT_EXCLUDED_TOOLS.join(",")}`,
    `--secret-env-vars=${COPILOT_TOKEN_ENV}`,
    ...allow.flatMap((rule) => ["--allow-tool", rule]),
    ...deny.flatMap((rule) => ["--deny-tool", rule]),
    "--model",
    params.model,
    ...(params.effortRung ? ["--reasoning-effort", params.effortRung] : []),
  ];
}

/**
 * The run's Copilot credential: a stored token (a fine-grained PAT with Copilot Requests, or a
 * `copilot login` token), or else the workflow's own job token, which Copilot accepts when the
 * workflow grants `copilot-requests: write` and bills to the org (the repo owner, on a personal
 * repo). `keyless` says which, so a refusal can name the missing permission.
 */
function resolveCopilotToken(): { token: string; keyless: boolean } {
  const stored = process.env[COPILOT_TOKEN_ENV]?.trim();
  if (stored) return { token: stored, keyless: false };
  return { token: getJobToken(), keyless: true };
}

const KEYLESS_HINT =
  "this run had no stored Copilot token, so it used the workflow's own token, which Copilot " +
  "accepts only when the workflow grants `copilot-requests: write` and the organization allows " +
  "Copilot CLI billed to it. grant the permission in the job's `permissions:` and check the " +
  "organization's Copilot policies, or store a Copilot token in Pullfrog. " +
  "[GitHub Copilot setup guide](https://pullfrog.com/docs/copilot)";

// ── runner ─────────────────────────────────────────────────────────────────────

type RunParams = {
  cliPath: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  keyless: boolean;
  /** where each invocation's `--usage-output-file` goes */
  usageDir: string;
  /** the session's totals before this invocation, which a resume's file includes */
  priorTotals: UsageTotals;
  onActivityTimeout?: (() => void) | undefined;
  onToolUse?: ((event: AgentToolUseEvent) => void) | undefined;
  onToolError?: ((event: AgentToolErrorEvent) => void) | undefined;
  /** the model behind `--model auto`, once Copilot has picked it and again whenever it switches */
  onModelPicked: (model: string) => void;
  todoTrackerCancel?: (() => void) | undefined;
  signal?: AbortSignal | undefined;
};

type CopilotRunResult = AgentResult & {
  sessionId?: string | undefined;
  totals: UsageTotals;
};

async function runCopilot(params: RunParams): Promise<CopilotRunResult> {
  const startTime = performance.now();
  const thinkingTimer = new ThinkingTimer();
  const output = new TailBuffer(DEFAULT_MAX_RETAINED_BYTES);
  const recentStderr: string[] = [];
  const pendingTools = new Map<string, { toolName: string; input: unknown }>();

  let eventCount = 0;
  let finalOutput = "";
  let sessionId: string | undefined;
  let sessionError: string | null = null;
  let stdoutBuffer = "";

  const usageFile = join(params.usageDir, `usage-${randomUUID()}.json`);

  function onEvent(event: CopilotEvent): void {
    switch (event.type) {
      case "session.start":
        sessionId = event.data.sessionId;
        return;
      case "session.resume":
        sessionId = event.data.sessionId ?? sessionId;
        return;
      case "session.auto_mode_resolved":
        log.info(`» copilot picked ${event.data.chosenModel}`);
        params.onModelPicked(event.data.chosenModel);
        return;
      case "assistant.message":
        if (event.data.parentToolCallId || !event.data.content.trim()) return;
        finalOutput = event.data.content.trim();
        log.box(finalOutput, { title: "Pullfrog" });
        return;
      case "assistant.reasoning":
        if (event.data.content.trim()) log.box(event.data.content.trim(), { title: "Pullfrog" });
        return;
      case "tool.execution_start": {
        thinkingTimer.markToolCall();
        const toolName = event.data.mcpToolName ?? event.data.toolName;
        pendingTools.set(event.data.toolCallId, { toolName, input: event.data.arguments });
        log.toolCall({ toolName: event.data.toolName, input: event.data.arguments });
        // an explicit report_progress supersedes plan-derived tracking, as on the other harnesses
        if (toolName === "report_progress") params.todoTrackerCancel?.();
        return;
      }
      case "tool.execution_complete": {
        thinkingTimer.markToolResult();
        const started = pendingTools.get(event.data.toolCallId);
        pendingTools.delete(event.data.toolCallId);
        if (event.data.error) log.info(`» tool error: ${event.data.error.message}`);
        if (!started) return;
        if (event.data.error) {
          params.onToolError?.({ toolName: started.toolName, error: event.data.error.message });
        }
        params.onToolUse?.({
          toolName: started.toolName,
          input: started.input,
          output: event.data.result?.content,
        });
        return;
      }
      case "session.error":
        sessionError = event.data.message;
        log.info(`» copilot error: ${event.data.message}`);
        return;
      case "session.warning":
        log.info(`» copilot warning: ${event.data.message}`);
        return;
      case "result":
        sessionId = event.sessionId;
        return;
      default:
        event satisfies never;
    }
  }

  try {
    const result = await spawn({
      cmd: params.cliPath,
      args: ["--usage-output-file", usageFile, ...params.args],
      cwd: process.cwd(),
      env: params.env,
      activityTimeout: AGENT_ACTIVITY_TIMEOUT_MS,
      onActivityTimeout: params.onActivityTimeout,
      signal: params.signal,
      stdio: ["ignore", "pipe", "pipe"],
      killGroup: true,
      retain: "none",
      onStdout: (chunk) => {
        output.append(chunk);
        markActivity();
        stdoutBuffer += chunk;
        const lines = stdoutBuffer.split("\n");
        stdoutBuffer = lines.pop() || "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          eventCount++;
          log.debug(trimmed);
          const idleMs = getIdleMs();
          if (idleMs > 10_000) {
            log.info(
              `» no activity for ${(idleMs / 1000).toFixed(1)}s (${eventCount} events processed so far)`
            );
          }
          const event = parseEvent(trimmed);
          if (event) onEvent(event);
        }
      },
      onStderr: (chunk) => {
        const trimmed = chunk.trim();
        if (!trimmed) return;
        recentStderr.push(trimmed);
        if (recentStderr.length > MAX_STDERR_LINES) recentStderr.shift();
        log.info(trimmed);
      },
    });

    const duration = performance.now() - startTime;
    log.info(`» copilot completed in ${Math.round(duration)}ms with exit code ${result.exitCode}`);

    const totals = readUsageTotals(usageFile) ?? params.priorTotals;
    const usage = usageSince({ totals, prior: params.priorTotals });

    if (result.exitCode !== 0 || sessionError) {
      const reason =
        sessionError ||
        recentStderr.join("\n") ||
        `unknown error - no output from Copilot CLI (exit ${result.exitCode})`;
      // refused before any model call, on the job token: the one cause we can name from our own state.
      // a refused model is not it, since Copilot accepted the token to say so
      const refused =
        totals.requests === params.priorTotals.requests && !copilotModelRefusal(reason);
      const error = params.keyless && refused ? `${reason}\n\n${KEYLESS_HINT}` : reason;
      log.error(`copilot exited with code ${result.exitCode}: ${reason}`);
      return {
        success: false,
        output: finalOutput || output.toString(),
        error,
        usage,
        sessionId,
        totals,
      };
    }

    return { success: true, output: finalOutput || output.toString(), usage, sessionId, totals };
  } catch (error) {
    const duration = performance.now() - startTime;
    const message = error instanceof Error ? error.message : String(error);
    const totals = readUsageTotals(usageFile) ?? params.priorTotals;
    const isActivityTimeout =
      error instanceof SpawnTimeoutError && error.code === SPAWN_ACTIVITY_TIMEOUT_CODE;
    const diagnosis =
      eventCount === 0
        ? "copilot produced 0 stdout events - check if the API is reachable"
        : `${eventCount} events were processed before the hang`;
    log.info(
      `» copilot ${isActivityTimeout ? "hung" : "failed"} after ${(duration / 1000).toFixed(1)}s: ${message}`
    );
    log.info(`» diagnosis: ${diagnosis}`);
    if (recentStderr.length > 0) log.info(`» recent stderr:\n${recentStderr.join("\n")}`);
    return {
      success: false,
      output: finalOutput || output.toString(),
      error: `${message} [${diagnosis}]`,
      usage: usageSince({ totals, prior: params.priorTotals }),
      sessionId,
      totals,
    };
  }
}

// ── agent ──────────────────────────────────────────────────────────────────────

export const copilot = agent({
  name: "copilot",
  install: installCopilotCli,
  run: async (ctx) => {
    const cliPath = await installCopilotCli();
    const copilotHome = join(ctx.tmpdir, ".copilot");
    mkdirSync(copilotHome, { recursive: true });
    writeCopilotSettings(copilotHome);
    installCopilotSkills(ctx, copilotHome);

    const repoServers = readRepoMcpServers(process.cwd());
    const mcpConfigPath = writeMcpConfig(ctx, repoServers);

    const model = resolveCopilotModel(ctx);
    // the ladder of the model that runs: the CLI refuses an effort beside `auto`
    const effort = resolveRunEffort({
      payload: ctx.payload,
      resolvedModel: `${COPILOT_PROVIDER}/${model}`,
    });
    const effortRung =
      effort.rung && COPILOT_EFFORTS.includes(effort.rung) ? effort.rung : undefined;
    if (effort.rung && !effortRung) {
      log.warning(`» effort ${effort.rung} not sent — Copilot doesn't accept that level`);
    }
    const baseArgs = buildArgs({
      ctx,
      mcpConfigPath,
      repoServers: Object.keys(repoServers),
      model,
      effortRung,
    });

    const credential = resolveCopilotToken();
    // a Copilot plan bills the run, never Pullfrog: its cost figure is the plan's own AI credits
    ctx.toolState.credential = "subscription";
    if (credential.keyless) log.info("» copilot: no stored token, using the workflow's job token");

    // the native shell, when on, gets the run env the user opted into; otherwise a filtered one.
    // either way the Copilot token is set explicitly and `--secret-env-vars` keeps it out of
    // shells and MCP servers, and no other GitHub token is left for Copilot to fall back on.
    const baseEnv = ctx.payload.shell === "enabled" ? process.env : filterEnv();
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      ...proxyEnv(),
      COPILOT_HOME: copilotHome,
      COPILOT_CACHE_HOME: join(ctx.tmpdir, ".copilot-cache"),
      COPILOT_AUTO_UPDATE: "false",
      COPILOT_PLUGIN_DIR_ONLY: "true",
      [COPILOT_TOKEN_ENV]: credential.token,
      [LOCAL_TOKEN_ENV]: ctx.mcpToken,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      PWD: process.cwd(),
    };
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    delete env.COPILOT_ALLOW_ALL;

    const runnerArgs = {
      cliPath,
      env,
      keyless: credential.keyless,
      usageDir: copilotHome,
      todoTrackerCancel: () => ctx.todoTracker?.cancel(),
      onToolError: ctx.onToolError,
      // footers and `WorkflowRun.model` name the model that ran, as on every other harness
      onModelPicked: (model: string) => {
        ctx.toolState.model = `${COPILOT_PROVIDER}/${model}`;
      },
    };
    const initial = await runCopilot({
      ...runnerArgs,
      priorTotals: NO_USAGE,
      args: [...baseArgs, "-p", ctx.instructions.full],
      onActivityTimeout: ctx.onActivityTimeout,
      onToolUse: ctx.onToolUse,
    });

    const result = await runPostRunRetryLoop({
      ctx,
      initialResult: initial,
      initialUsage: initial.usage,
      canResume: (r) => r.sessionId !== undefined,
      resume: async (c) =>
        runCopilot({
          ...runnerArgs,
          priorTotals: c.previousResult.totals,
          args: [...baseArgs, `--resume=${c.previousResult.sessionId ?? ""}`, "-p", c.prompt],
          signal: c.signal,
        }),
    });

    if (result.success) {
      await ctx.todoTracker?.flush();
    } else {
      ctx.todoTracker?.cancel();
    }
    return result;
  },
});
