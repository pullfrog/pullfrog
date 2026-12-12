import { spawnSync } from "node:child_process";
import { existsSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import * as yes from "yes";
import type { ToolState } from "../toolState.ts";
import { log } from "./cli.ts";
import { installFromNpmTarball } from "./install.ts";
import { filterEnv } from "./secrets.ts";
import { spawn } from "./subprocess.ts";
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
 * ensure the agent-browser daemon is running by issuing a real command.
 *
 * agent-browser is stateful — it manages a persistent browser process via a
 * daemon that communicates over a Unix socket. we start the daemon here,
 * outside of ShellTool, because ShellTool's child process lifecycle would
 * kill it between invocations and the daemon must survive across calls.
 *
 * despite ShellTool commands running inside unshare-sandboxed namespaces,
 * they can still reach this daemon because the Unix socket is discoverable
 * regardless of unshare's PID/mount isolation. starting the daemon in the
 * host namespace keeps it alive while sandboxed shells come and go.
 *
 * agent-browser auto-starts its daemon on the first CLI invocation and
 * keeps it alive via the socket for subsequent commands.
 * we run `open about:blank` as the seed command to trigger this.
 * idempotent — only runs once.
 */
export function ensureBrowserDaemon(toolState: ToolState): Promise<string | undefined> {
  starting ??= startBrowserDaemon(toolState);
  return starting;
}

async function startBrowserDaemon(toolState: ToolState): Promise<string | undefined> {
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

  const browser = { binDir, env: buildEnv() };
  log.info("starting browser daemon...");
  let error = openBlank(browser);
  // a runner with no system Chrome, such as a self-hosted one, gets Chrome for Testing in agent-browser's
  // own cache, here on the host where the daemon reads it: the agent's sandboxed shell cannot put it there (#1855)
  if (error && !findSystemChromePath()) {
    log.info(`${error}\ninstalling Chrome for Testing...`);
    error = (await installChrome(browser)) ?? openBlank(browser);
  }
  if (error) {
    log.error(error);
    toolState.browserDaemon = { error };
    return error;
  }

  toolState.browserDaemon = { binDir };
  log.info("browser daemon ready");
}

type BrowserRuntime = { binDir: string; env: Record<string, string> };

/** `open about:blank` starts the daemon and returns once it and the browser are ready. returns the failure, if any. */
function openBlank(browser: BrowserRuntime): string | undefined {
  const seed = spawnSync(join(browser.binDir, "agent-browser"), ["open", "about:blank"], {
    env: browser.env,
    stdio: "pipe",
    encoding: "utf-8",
    timeout: 30_000,
  });
  if (seed.status === 0) {
    log.debug(`seed command done (exit=0): ${(seed.stdout || "").trim()}`);
    return undefined;
  }
  const output = (seed.stderr || seed.stdout || seed.error?.message || "unknown error").trim();
  return `agent-browser open about:blank failed (exit=${seed.status}): ${output}`;
}

/** returns the failure, if any. a download, so it runs async rather than block the MCP server for minutes. */
async function installChrome(browser: BrowserRuntime): Promise<string | undefined> {
  const result = await yes.try(
    spawn({
      cmd: join(browser.binDir, "agent-browser"),
      args: ["install"],
      env: browser.env,
      timeout: 300_000,
      activityTimeout: 0,
    })
  );
  if (result instanceof Error) return `agent-browser install failed: ${result.message}`;
  if (result.exitCode === 0) return undefined;
  return `agent-browser install failed (exit=${result.exitCode}): ${(result.stderr || result.stdout).trim()}`;
}

export function closeBrowserDaemon(toolState: ToolState): void {
  const binDir = toolState.browserDaemon?.binDir;
  delete toolState.browserDaemon;
  starting = undefined;
  if (!binDir) return;

  try {
    log.info("closing browser daemon...");
    spawnSync(join(binDir, "agent-browser"), ["close"], {
      env: filterEnv(),
      stdio: "pipe",
      timeout: 10_000,
    });
    log.info("browser daemon closed");
  } catch {
    // best-effort
  }
}
