import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { killBackgroundProcesses, spawnShell } from "../mcp/shell.ts";
import type { ToolState } from "../toolState.ts";
import { log } from "./cli.ts";
import { installFromNpmTarball } from "./install.ts";
import { getSandboxMethod } from "./sandbox.ts";
import { filterEnv } from "./secrets.ts";
import { getDevDependencyVersion } from "./version.ts";

// agent-browser already discovers chrome via `which` and the playwright cache as fallbacks,
// so this list only needs to cover the GHA ubuntu-latest runner where we know the exact path.
const CHROME_PATHS = ["/usr/bin/google-chrome-stable"];

let systemChromePath: string | undefined;

function findSystemChromePath(): string | undefined {
  if (typeof systemChromePath === "string") {
    // return cached result but normalize to undefined if empty
    return systemChromePath || undefined;
  }
  for (const p of CHROME_PATHS) {
    if (existsSync(p)) {
      systemChromePath = p;
      log.info(`found system chrome: ${p}`);
      return p;
    }
  }
  // set to an empty string to indicate no system chrome found
  // and to avoid repeated lookups
  systemChromePath = "";
  log.info(`no system chrome found (checked: ${CHROME_PATHS.join(", ")})`);
}

function buildEnv(): Record<string, string> {
  const env: Record<string, string> = { ...filterEnv() };
  const chromePath = findSystemChromePath();
  if (chromePath) {
    env.AGENT_BROWSER_EXECUTABLE_PATH = chromePath;
  }
  return env;
}

/** shared by concurrent shell calls, which must not install or start it twice. */
let starting: Promise<string | undefined> | undefined;

/**
 * ensure the agent-browser daemon is running, once per run.
 *
 * the daemon keeps the browser between commands, so it cannot live in a shell call's own PID namespace,
 * which ends with the call. it gets one that lasts the run, behind the same seal: the agent's shell
 * drives it over its Unix socket, and can name the file to open, the path to save to and the browser
 * to run. the CLI finds it by that socket alone, so being in another namespace does not matter.
 */
export function ensureBrowserDaemon(params: BrowserParams): Promise<string | undefined> {
  starting ??= startBrowserDaemon(params);
  return starting;
}

type BrowserParams = { toolState: ToolState; seal: boolean };

async function startBrowserDaemon(params: BrowserParams): Promise<string | undefined> {
  const toolState = params.toolState;
  const agentBrowserVersion = getDevDependencyVersion("agent-browser");
  log.info(`installing agent-browser@${agentBrowserVersion}...`);
  let cli: string;
  try {
    // this runs on the agent's demand, when the npm it would use is the agent's to rewrite. a tarball
    // needs no npm, and lands where the agent cannot reach what this process then runs.
    cli = await installFromNpmTarball({
      packageName: "agent-browser",
      version: agentBrowserVersion,
      executablePath: "bin/agent-browser.js",
    });
  } catch (cause) {
    const error = `agent-browser install failed: ${cause instanceof Error ? cause.message : String(cause)}`;
    log.error(error);
    toolState.browserDaemon = { error };
    return error;
  }
  log.info("agent-browser installed");

  const binDir = dirname(cli);
  if (!existsSync(join(binDir, "agent-browser"))) symlinkSync(cli, join(binDir, "agent-browser"));
  // its launcher makes the native binary beside it executable on first use, and the sandbox cannot
  for (const file of readdirSync(binDir)) chmodSync(join(binDir, file), 0o755);

  log.info("starting browser daemon...");
  const error = await holdDaemon({ binDir, seal: params.seal });
  if (error) {
    log.error(error);
    toolState.browserDaemon = { error };
    return error;
  }

  toolState.browserDaemon = { binDir };
  log.info("browser daemon ready");
}

const READY = "pullfrog-browser-ready";

/** holds the daemon's sandbox open: killing it ends the daemon and the browser. */
let holderPid: number | undefined;

/** starts the daemon in a sandbox that stays open after it. returns the failure, if any. */
async function holdDaemon(params: { binDir: string; seal: boolean }): Promise<string | undefined> {
  const env = buildEnv();
  env.PATH = `${params.binDir}:${env.PATH ?? ""}`;
  // `open` starts the daemon and returns once it and the browser are ready. a runner with no system
  // Chrome, such as a self-hosted one, gets Chrome for Testing in agent-browser's own cache (#1855).
  const open = "agent-browser open about:blank";
  const systemChrome = findSystemChromePath();
  const start = systemChrome ? open : `${open} || { agent-browser install && ${open}; }`;
  const holder = spawnShell({
    command: `{ ${start}; } 2>&1 && echo ${READY} && exec tail -f /dev/null`,
    env,
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "ignore"],
    seal: params.seal,
  });
  holderPid = holder.pid;

  let output = "";
  const timeoutMs = systemChrome ? 30_000 : 360_000;
  const failure = await new Promise<string | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(`no answer in ${timeoutMs / 1000}s`), timeoutMs);
    const settle = (reason?: string) => {
      clearTimeout(timer);
      resolve(reason);
    };
    holder.stdout?.on("data", (chunk) => {
      output += chunk;
      if (output.includes(READY)) settle();
    });
    holder.once("error", (error) => settle(error.message));
    holder.once("close", (code) => settle(`exit=${code}`));
  });
  // neither may keep the action alive once the run is over
  holder.stdout?.destroy();
  holder.unref();
  if (!failure) return undefined;
  await killHolder();
  return `agent-browser did not start (${failure}): ${output.trim()}`;
}

async function killHolder(): Promise<void> {
  if (holderPid) await killBackgroundProcesses([holderPid]);
  holderPid = undefined;
}

export async function closeBrowserDaemon(toolState: ToolState): Promise<void> {
  const binDir = toolState.browserDaemon?.binDir;
  delete toolState.browserDaemon;
  starting = undefined;
  // outside CI there is no namespace to end, and the daemon left the holder's process group
  if (binDir && getSandboxMethod() === "none") {
    spawnSync(join(binDir, "agent-browser"), ["close"], {
      env: filterEnv(),
      stdio: "ignore",
      timeout: 10_000,
    });
  }
  await killHolder();
}
