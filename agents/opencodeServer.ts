import { spawn as nodeSpawn } from "node:child_process";
import { totalmem } from "node:os";
import { isDebugEnabled } from "../utils/activity.ts";
import { log } from "../utils/cli.ts";
import { isTrackedChild, trackChild, untrackChild } from "../utils/subprocess.ts";
import { opencodeGeneration } from "./opencodeGeneration.ts";
import { type ServerHandle, withServerStderr } from "./opencodeSession.ts";
import { MAX_STDERR_LINES } from "./shared.ts";

/** fleet p99 is ~10s, but a loaded self-hosted host binds in ~25s with nothing else running (#1656). */
const SERVE_BIND_TIMEOUT_MS = 120_000;

export const SERVE_BIND_TIMEOUT_MARKER = "waiting for opencode serve to bind";

/**
 * Spawn `<cliPath> serve --port 0 --hostname 127.0.0.1` and wait for the
 * "server listening on http://..." stdout line (V1 prefixes it "opencode ").
 *
 * Direct node:child_process.spawn instead of our `spawn()` wrapper because
 * the wrapper's contract is "Promise<SpawnResult> that resolves on exit" —
 * we need a handle that stays alive across many session.prompt() calls.
 * We still register with `trackChild()` so Ctrl-C kills the server alongside
 * everything else.
 */
export function bootOpencodeServer(params: {
  cliPath: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** INFO on a startup retry too: a bootstrap that hangs logs nothing at ERROR (#1769). */
  verbose: boolean;
}): Promise<ServerHandle> {
  // --print-logs routes opencode's own logger to stderr (it otherwise writes
  // only to a log file inside the throwaway per-run HOME, which nothing reads).
  // that logger is the ONLY place the server records the cause behind a 500
  // `UnknownError` + `ref` — without it `recentStderr` is empty and an invalid
  // repo config is undiagnosable. ERROR level keeps the ring buffer signal-dense.
  //
  // a debug run raises that to INFO, the only way to see a stall that produces
  // no error at all: opencode logs the provider request as `stream` at INFO
  // (`session/llm.ts`), so at ERROR a silent provider leaves the buffer empty
  // with no evidence the request was even issued. INFO and not DEBUG
  // deliberately — the `stream` line carries only provider/model/session
  // metadata, while DEBUG can carry payloads, and these logs are readable by
  // anyone with repo read. see wiki/opencode-silent-stall.md.
  const logLevel = isDebugEnabled() || params.verbose ? "INFO" : "ERROR";
  if (logLevel !== "ERROR")
    log.info(
      `» opencode log level: ${logLevel} (${params.verbose ? "startup retry" : "debug run"})`
    );
  // V1's CLI takes the level upper-case and V2's lower-case; each refuses the other's spelling.
  const level = opencodeGeneration() === 2 ? logLevel.toLowerCase() : logLevel;
  const proc = nodeSpawn(
    params.cliPath,
    ["serve", "--port", "0", "--hostname", "127.0.0.1", "--print-logs", "--log-level", level],
    {
      cwd: params.cwd,
      env: params.env,
      stdio: ["ignore", "pipe", "pipe"],
      // detached + killGroup so SIGKILL nukes the whole tree: node_modules/
      // opencode-ai/bin/opencode is a Node shim that spawnSync's the native
      // binary; without process-group kill the native binary is reparented
      // to PID 1 and never dies. mirrors the same fix in runOpenCode's
      // original spawn().
      detached: true,
    }
  );
  trackChild({ child: proc, killGroup: true });

  const recentStderr: string[] = [];
  proc.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (!text) return;
    recentStderr.push(text);
    if (recentStderr.length > MAX_STDERR_LINES) recentStderr.shift();
    log.debug(`[opencode serve] ${text}`);
  });

  let closed = false;
  let exitCause: string | undefined;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    untrackChild(proc);
    // `killed` only records a signal WE sent. a server that already died has
    // fired its `close` event, and waiting for it again hangs the run until
    // the outer watchdog kills it.
    if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
      try {
        process.kill(-proc.pid, "SIGTERM");
      } catch {
        proc.kill("SIGTERM");
      }
      // give the server 2s to exit cleanly, then SIGKILL the group.
      await new Promise<void>((resolve) => {
        const escalator = setTimeout(() => {
          if (!proc.killed) {
            try {
              process.kill(-proc.pid!, "SIGKILL");
            } catch {
              proc.kill("SIGKILL");
            }
          }
        }, 2000);
        proc.once("close", () => {
          clearTimeout(escalator);
          resolve();
        });
      });
    }
  };

  return new Promise<ServerHandle>((resolve, reject) => {
    // serve logs `[opencode ]server listening on http://<host>:<port>` once
    // bound. parse it out, then resolve. drain remaining stdout to debug.
    let buffer = "";
    let resolved = false;
    const onStdout = (chunk: Buffer) => {
      const text = chunk.toString();
      buffer += text;
      if (!resolved) {
        const match = buffer.match(/server listening on (https?:\/\/[^\s]+)/);
        if (match?.[1]) {
          resolved = true;
          resolve({ baseUrl: match[1], proc, close, recentStderr, exitCause: () => exitCause });
          // keep draining for debug visibility after handover.
        }
      }
      // log any stdout line that's not the listening sentinel at debug level
      // so a noisy serve startup is visible without polluting info logs.
      const lines = text.split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.includes("server listening")) {
          log.debug(`[opencode serve] ${trimmed}`);
        }
      }
    };
    proc.stdout?.on("data", onStdout);

    proc.once("error", (err) => {
      if (!resolved) {
        reject(new Error(`failed to spawn opencode serve: ${err.message}`));
      }
    });
    proc.once("exit", (code, signal) => {
      // untracked means we killed it: `close()`, or `killTrackedChildren()` on a timeout or cancel.
      if (!resolved || !isTrackedChild(proc)) return;
      exitCause = describeServerExit(code, signal);
      log.warning(withServerStderr(`» ${exitCause}`, recentStderr));
    });
    proc.once("close", (code, signal) => {
      if (!resolved) {
        const tail = recentStderr.slice(-5).join("\n");
        reject(
          new Error(
            `opencode serve exited before ready (code=${code} signal=${signal})${tail ? `\n${tail}` : ""}`
          )
        );
      }
    });

    // safety: if the listening line never arrives, bail.
    const bootTimeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        const tail = recentStderr.slice(-5).join("\n");
        void close();
        reject(
          new Error(
            `timed out after ${SERVE_BIND_TIMEOUT_MS / 1000}s ${SERVE_BIND_TIMEOUT_MARKER}${tail ? `\n${tail}` : ""}`
          )
        );
      }
    }, SERVE_BIND_TIMEOUT_MS);
    bootTimeout.unref?.();
  });
}

/**
 * Name why the server died under a live run. Our own kills untrack it first, so
 * a SIGKILL arriving here is almost always the kernel's OOM killer, and the
 * memory the job may use is what the customer needs to act on it.
 */
function describeServerExit(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal !== "SIGKILL") return `opencode server exited mid-run (${signal ?? `code ${code}`})`;
  // a cgroup limit (k8s, ARC) is what the OOM killer enforces; with none it reads 0 or UINT64_MAX.
  const limit = process.constrainedMemory();
  const memoryGb = ((limit > 0 ? Math.min(limit, totalmem()) : totalmem()) / 1024 ** 3).toFixed(1);
  return `opencode server was killed (SIGKILL) mid-run, usually by the kernel OOM killer — this runner has ${memoryGb} GB of memory`;
}
