// OpenCode-as-source-of-truth for BYOK detection.
//
// `opencode models` returns the `provider/model` specifiers that OpenCode
// can actually route given the current env (workflow env block + GH Actions
// secrets) and `auth.json` (Codex / future managed credentials). This is
// authoritative — strictly more accurate than the static
// `provider.envVars + provider.managedCredentials` catalog in `models.ts`
// for the "do we have BYOK auth?" gate. The catalog can (and will) miss
// new auth shapes; OpenCode itself can't.
//
// Two captures per run:
//   1. `captureBaselineModels` — called BEFORE Pullfrog-stored credentials
//      (dbSecrets + Codex auth.json) land in the env. The set OpenCode can
//      serve from the runner's pre-existing environment alone.
//   2. `captureAuthorizedModels` — called AFTER dbSecrets merge + Codex
//      auth.json materialization. The authoritative set for BYOK
//      decisions (validateAgentApiKey).
//
// The set difference (`authorized - baseline`) is the contribution of
// Pullfrog-stored auth to this run — logged once for operator visibility,
// and the proof `autoSelectModel` needs before pinning a subscription's model.
//
// Memoized at module scope so the two consumers
// (`validateAgentApiKey` + `autoSelectModel`) share one shell-out.

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type CredentialCreateInput,
  isConflictError,
  isServiceUnavailableError,
  OpenCode,
  type OpenCodeClient,
} from "@opencode/client";
import * as yes from "yes";
import { opencodeGeneration } from "../agents/opencodeGeneration.ts";
import { bootOpencodeServer, SERVE_BIND_TIMEOUT_MARKER } from "../agents/opencodeServer.ts";
import { withServerStderr } from "../agents/opencodeSession.ts";
import { log } from "./cli.ts";
import { getSubscriptionDataHome, openCodeV2Credentials } from "./codexHome.ts";
import { renderFailure } from "./failureBody.ts";

let baseline: Set<string> | undefined;
let authorized: Set<string> | undefined;
let byok = new Set<string>();
let failure: string | undefined;
let catalogFailure: string | undefined;

const DEFAULT_MODELS_URL = "https://models.opencode.ai";

// the CLI paints its errors; these get re-rendered into a PR comment where raw
// SGR escapes read as literal `[91m` noise.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching SGR escapes is the point
const ANSI_PATTERN = /\[[0-9;]*m/g;

/**
 * HOME and XDG dirs for every opencode subprocess, all inside this run. the runner user's own
 * are shared by every run on a self-hosted host, and so is opencode's SQLite db in them (#1475).
 */
export function openCodeHomeEnv(tmpdir: string) {
  const dataHome = getSubscriptionDataHome() ?? join(tmpdir, ".local", "share");
  const catalog = modelsCatalogPath(tmpdir);
  return {
    HOME: tmpdir,
    XDG_CONFIG_HOME: join(tmpdir, ".config"),
    XDG_DATA_HOME: dataHome,
    XDG_CACHE_HOME: join(tmpdir, ".cache"),
    XDG_STATE_HOME: join(tmpdir, ".local", "state"),
    // named so it is never the runner user's own: locally the data home is their real one, and
    // V2 keeps credentials in this db, which `resetOpenCodeDb` deletes.
    OPENCODE_DB: join(dataHome, "opencode", "pullfrog.db"),
    // the seeded catalog: V1 reads this path by default, V2 only through the variable. V2 then never
    // swaps in a later download, so the variable is set only once the seed has written the file.
    OPENCODE_MODELS_PATH:
      process.env.OPENCODE_MODELS_PATH || (existsSync(catalog) ? catalog : undefined),
  };
}

/** where `seedModelsCatalog` writes: the cache file V1 reads first, named as V1 names it. */
function modelsCatalogPath(tmpdir: string): string {
  const source = process.env.OPENCODE_MODELS_URL || DEFAULT_MODELS_URL;
  const name =
    source === DEFAULT_MODELS_URL
      ? "models.json"
      : `models-${createHash("sha1").update(source).digest("hex")}.json`;
  return join(tmpdir, ".cache", "opencode", name);
}

/**
 * V2 keeps credentials in the run's database, and the credential pool can swap a chain between a
 * capture and the agent's server, so each starts on an empty one. V1 reads auth.json itself.
 */
export function resetOpenCodeDb(env: { OPENCODE_DB: string }): void {
  if (opencodeGeneration() !== 2) return;
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${env.OPENCODE_DB}${suffix}`, { force: true });
}

/**
 * Hand a V2 server the subscriptions installed into auth.json, which it never reads itself. Call it
 * before anything loads the project, whose plugins read the credential. see wiki/opencode-v2.md.
 */
export async function addSubscriptionCredentials(params: {
  client: OpenCodeClient;
  credentials: CredentialCreateInput[];
  options?: OpenCode.RequestOptions;
}): Promise<void> {
  for (const credential of params.credentials) {
    await params.client.credential.create(credential, params.options).catch((error) => {
      // a startup retry's server opens the first one's database, whose copy may have rotated since
      if (!isConflictError(error)) throw error;
    });
  }
}

/**
 * V2 refreshes an expiring token as soon as a server loads the project, and a capture exits with no
 * way to hand back the chain it rotated. So it never sees one expiring.
 */
function captureCredentials() {
  const expires = Date.now() + 3_600_000;
  return openCodeV2Credentials().map((credential) => ({
    ...credential,
    value: { ...credential.value, expires },
  }));
}

const fetchCatalog = yes.query({
  run: async (url: string, ctx: yes.Context) => {
    const response = await fetch(url, { signal: ctx.signal });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    const text = await response.text();
    // a proxy's HTML page would be deleted by opencode on read, leaving it on the snapshot anyway
    JSON.parse(text);
    return text;
  },
  name: "models catalog",
  timeout: 10_000,
  retry: [1000],
});

/**
 * Downloads opencode's model catalog into the file it reads first (`packages/core/src/models-dev.ts`),
 * before any opencode process starts. With that file missing, opencode serves the snapshot compiled
 * into its binary and swaps in the live catalog only if a background download lands in time, so a
 * model released after the build fails at session start whenever the download loses (#1520).
 */
export async function seedModelsCatalog(tmpdir: string): Promise<void> {
  const source = process.env.OPENCODE_MODELS_URL || DEFAULT_MODELS_URL;
  const result = await yes.try(fetchCatalog(`${source}/api.json`));
  if (result instanceof Error) {
    // undici's own message is a bare "fetch failed"; the cause names the DNS, TLS or socket error
    catalogFailure =
      result.cause instanceof Error ? `${result.message}: ${result.cause.message}` : result.message;
    log.warning(
      `» could not download opencode's model catalog (${catalogFailure}). opencode falls back to the snapshot built into it, which lacks models released since that build.`
    );
    return;
  }
  const file = modelsCatalogPath(tmpdir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, result);
}

/** Why `seedModelsCatalog` failed, leaving opencode on its build-time snapshot. */
export function getModelsCatalogFailure(): string | undefined {
  return catalogFailure;
}

/** a busy self-hosted runner has taken over a minute to activate opencode's plugins (#1803). */
const PLUGIN_ACTIVATION_MS = 120_000;

export const PLUGINS_INACTIVE_MARKER = "OpenCode's plugins did not finish activating";

/**
 * Runs `params.run` until V2 stops refusing it for plugins still activating, for up to
 * `PLUGIN_ACTIVATION_MS`. The server waits 5s for activation before each refusal, and a V1
 * capture's attempt is a whole new process, so the deadline is wall-clock rather than a count.
 */
export function awaitPluginActivation<T>(params: {
  name: string;
  run: () => Promise<T>;
  isRefusal: (error: unknown) => boolean;
}): Promise<T> {
  const deadline = Date.now() + PLUGIN_ACTIVATION_MS;
  return yes.query({
    name: params.name,
    run: params.run,
    retry: (error) => (params.isRefusal(error) && Date.now() < deadline ? 1000 : -1),
    on: {
      retry: (event) => {
        if (event.attempt === 1)
          log.info(`» ${params.name}: waiting for opencode's plugins to activate`);
      },
      failure: (event) => {
        if (!params.isRefusal(event.error)) return;
        throw new Error(
          renderFailure({
            headline: `${PLUGINS_INACTIVE_MARKER} within ${PLUGIN_ACTIVATION_MS / 60_000} minutes on this runner.`,
            detail:
              "That is usually a slow or busy self-hosted runner, and a re-run usually gets through.",
          })
        );
      },
    },
  })();
}

class PluginsActivating extends Error {}

async function readModels(params: { cliPath: string; tmpdir: string }): Promise<Set<string>> {
  // a runner that ran out the deadline in the baseline capture will not activate in the next one,
  // nor bind a server it could not bind then.
  if (
    [PLUGINS_INACTIVE_MARKER, SERVE_BIND_TIMEOUT_MARKER].some((marker) => failure?.includes(marker))
  )
    return new Set();
  const env = { ...process.env, ...openCodeHomeEnv(params.tmpdir) };
  resetOpenCodeDb(env);
  const probe = {
    cliPath: params.cliPath,
    // `models` exits mid plugin-dependency install, leaving its flock under XDG_STATE_HOME; shared
    // with the server, that lock held `session.create` until it went stale at 60s (#1513).
    env: { ...env, XDG_STATE_HOME: join(params.tmpdir, ".local", "state-introspection") },
  };
  const listed = await yes.try(
    opencodeGeneration() === 2 ? listServedModels(probe) : listCliModels(probe)
  );
  if (listed instanceof Error) {
    failure = listed.message;
    return new Set();
  }
  failure = undefined;
  return new Set(listed);
}

/**
 * V2's models, from one server asked until its plugins finish activating. `models --standalone`
 * boots a private server per call, so on a slow runner every retry restarted activation (#1867).
 */
async function listServedModels(params: {
  cliPath: string;
  env: NodeJS.ProcessEnv;
}): Promise<string[]> {
  const password = randomBytes(24).toString("base64url");
  const server = await bootOpencodeServer({
    cliPath: params.cliPath,
    env: { ...params.env, OPENCODE_PASSWORD: password },
    cwd: process.cwd(),
    verbose: false,
  });
  try {
    const client = OpenCode.make({
      baseUrl: server.baseUrl,
      headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
    });
    const location = { directory: process.cwd() };
    // a hung startup is real (#1681), and nothing else would end one before the job's timeout
    const signal = AbortSignal.timeout(PLUGIN_ACTIVATION_MS);
    const credentials = captureCredentials();
    const models = await awaitPluginActivation({
      name: "opencode models",
      run: async () => {
        await addSubscriptionCredentials({ client, credentials, options: { signal } });
        return client.model.list({ location }, { signal });
      },
      isRefusal: (error) =>
        signal.aborted || (isServiceUnavailableError(error) && error.service === "plugin"),
    });
    return models.data.map((model) => `${model.providerID}/${model.id}`);
  } catch (error) {
    // a 500 names only a ref; the cause is in the server's own log line
    throw new Error(
      withServerStderr(error instanceof Error ? error.message : String(error), server.recentStderr)
    );
  } finally {
    await server.close();
  }
}

/** V1's `opencode models`, one process per attempt. */
async function listCliModels(params: {
  cliPath: string;
  env: NodeJS.ProcessEnv;
}): Promise<string[]> {
  const stdout = await awaitPluginActivation({
    name: "opencode models",
    isRefusal: (error) => error instanceof PluginsActivating,
    run: async () => {
      // spawnSync, not execFileSync: we want opencode's stderr as a value rather
      // than a throw, and `stdio` keeps it out of the job log (execFileSync leaks
      // it to the parent, so a config error printed once per capture).
      const result = spawnSync(params.cliPath, ["models"], {
        encoding: "utf-8",
        timeout: 30_000,
        env: params.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (result.status === 0) return result.stdout;
      // a timeout or spawn failure kills the child before it writes stderr, so
      // `result.error` carries the only reason there is. without folding it in,
      // `failure` stays undefined and the empty set reaches validateAgentApiKey
      // as a bare "you have no key" verdict for what is really a runner problem.
      const stderr = (result.stderr ?? "").replace(ANSI_PATTERN, "").trim();
      const reason = stderr || result.error?.message;
      log.debug(`» \`opencode models\` failed (${result.status}): ${reason}`);
      // a config error stays fatal (#1658).
      // a probe that ran out its 30s on a slow runner gets the same retries; a killed one holds up nothing (#1862)
      const timedOut =
        result.error !== undefined && "code" in result.error && result.error.code === "ETIMEDOUT";
      throw timedOut ? new PluginsActivating(reason) : new Error(reason);
    },
  });
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Why the last `opencode models` came back empty, in opencode's own words.
 *
 * An unloadable repo config (`opencode.json`, `.opencode/**`) is the common cause
 * and is fatal — opencode's schema is strict, so every later invocation fails the
 * same way. Without this the empty set reaches `validateAgentApiKey` and the run
 * dies telling the user to go add provider secrets, which is a false lead.
 */
export function getModelsFailure(): string | undefined {
  return failure;
}

/** Snapshot the set of models OpenCode can serve from the current env, BEFORE
 * Pullfrog-stored credentials are merged in. Call once early in `main.ts`. */
export async function captureBaselineModels(params: {
  cliPath: string;
  tmpdir: string;
}): Promise<void> {
  baseline = await readModels(params);
  log.debug(`» opencode baseline: ${baseline.size} models`);
}

/** Snapshot the set of models OpenCode can serve AFTER dbSecrets +
 * Codex auth.json are in place. Logs the diff against the baseline as
 * `» BYOK auth enabled N model(s): …`. */
export async function captureAuthorizedModels(params: {
  cliPath: string;
  tmpdir: string;
}): Promise<void> {
  authorized = await readModels(params);
  const base = baseline;
  if (base) {
    byok = new Set([...authorized].filter((m) => !base.has(m)));
    if (byok.size > 0) {
      log.info(`» BYOK auth enabled ${byok.size} model(s): ${[...byok].join(", ")}`);
    }
  }
  log.debug(`» opencode authorized: ${authorized.size} models`);
}

/** A run claude-code or codex serves lists nothing: that harness checks its own credential, which
 * `confirmNativeAgent` has just found, so the one model it runs is the authorized set. */
export function authorizeNativeModel(model: string): void {
  authorized = new Set([model]);
}

/** The models opencode lists only because of Pullfrog-stored auth. */
export function getByokModels(): ReadonlySet<string> {
  return byok;
}

/** A model whose credential the pool just probed. Added directly: a second
 * `opencode models` would run inside the checkout and load the repo's own
 * `.opencode` plugins, which can outlast its timeout and empty the set. */
export function authorizeModel(model: string): void {
  getAuthorizedModels().add(model);
}

/** Authorized set captured after Pullfrog-stored auth is applied. Throws if
 * called before `captureAuthorizedModels` — the call sites (api-key
 * validation, auto-select) all run strictly after capture. */
export function getAuthorizedModels(): Set<string> {
  if (!authorized) {
    throw new Error("getAuthorizedModels called before captureAuthorizedModels");
  }
  return authorized;
}
