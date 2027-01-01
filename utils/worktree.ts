import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import type { DirtyFiles } from "../toolState.ts";
import { log } from "./cli.ts";
import { $ } from "./shell.ts";

/** "" for what holds no content: a deleted file, or an untracked directory, which git lists as one path. */
function contentHash(path: string): string {
  try {
    const stat = lstatSync(path);
    // a fifo put where a tracked file was would block the read for good
    if (!stat.isFile() && !stat.isSymbolicLink()) return "";
    const content = stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path);
    return createHash("sha256").update(content).digest("hex");
  } catch {
    return "";
  }
}

function dirtyFiles(cwd: string): DirtyFiles {
  // `--branch` puts a header first: `$` trims its output, and a record can start with a space
  const args = ["status", "--porcelain", "-z", "--branch", "--no-ahead-behind", "--no-renames"];
  const records = $("git", args, { cwd, log: false }).split("\0").slice(1).filter(Boolean);
  if (records.length === 0) return new Map();
  const root = $("git", ["rev-parse", "--show-toplevel"], { cwd, log: false });
  return new Map(
    records.map((record) => {
      const path = record.slice(3);
      return [path, { status: record.slice(0, 2), content: contentHash(join(root, path)) }];
    })
  );
}

/** the checkout as the agent finds it. undefined when git can't say, and every edit then counts as the run's. */
export function snapshotDirtyFiles(): DirtyFiles | undefined {
  try {
    const files = dirtyFiles(process.cwd());
    if (files.size > 0)
      log.info(`» ${files.size} path(s) were uncommitted before the run, which leaves them alone`);
    return files;
  } catch {
    return undefined;
  }
}

/**
 * what the run left uncommitted, as `git status --porcelain` lines. a path that was dirty at the start
 * counts only once its content changes: an earlier workflow step's file is not the agent's to commit or discard.
 */
export function uncommittedEdits(params: { cwd: string; start: DirtyFiles | undefined }): string {
  const start: DirtyFiles = params.start ?? new Map();
  const startDirs = [...start.keys()].filter((path) => path.endsWith("/"));
  return (
    [...dirtyFiles(params.cwd)]
      .filter(([path, file]) => start.get(path)?.content !== file.content)
      // once the run commits a file in an untracked directory, git lists the rest of it one by one
      .filter(
        ([path, file]) => file.status !== "??" || !startDirs.some((dir) => path.startsWith(dir))
      )
      .map(([path, file]) => `${file.status} ${path}`)
      .join("\n")
  );
}

/**
 * `git status --short` for the prompt. through `$()`, so a fsmonitor left in `.git/config` on a
 * reused self-hosted workspace runs in the sandbox, not with this process's whole environment.
 */
export function gitStatusSummary(): string | undefined {
  try {
    return $("git", ["status", "--short"], { log: false }) || "(clean)";
  } catch {
    // git not available or not in a repo
    return undefined;
  }
}

/**
 * tracked paths with staged or unstaged modifications.
 *
 * `cwd` is not optional decoration: the CLI does NOT start inside the checkout.
 * `runCli.ts` launches it from a bootstrap tmpdir (published) or `actionRoot` (a
 * tarball action checkout with no `.git`), and `main.ts` only chdirs into the
 * repo later. A caller that runs before that chdir and relies on `process.cwd()`
 * gets `exit 129 — Not a git repository` and, since this throws, kills the run:
 * that is exactly what 0.1.54 did to every customer. Pass the repo dir.
 */
export function dirtyTrackedPaths(params: { cwd?: string } = {}): Set<string> {
  const output = $("git", ["diff", "--name-only", "HEAD"], {
    cwd: params.cwd ?? process.cwd(),
    log: false,
  });
  return new Set(output.split("\n").filter(Boolean));
}

/**
 * discard tracked-file mods that appeared since the `before` snapshot, so the
 * customer checkout is clean before agent tools run — any dirt makes
 * `checkout_pr` refuse for the rest of the run. paths already dirty at snapshot
 * time are left alone, and untracked files (`node_modules`, etc.) are never
 * touched.
 *
 * attribution is by WINDOW, not by writer: every tracked path dirtied while the
 * window was open gets reverted, whoever wrote it. a caller must therefore close
 * its window before the agent can write, or it will discard the agent's own work
 * (#1146 — background prep cannot make that guarantee).
 *
 * `actor` names the phase that owns the window and is what the log line blames.
 */
export function restoreDirtiedSince(params: {
  before: Set<string>;
  actor: string;
  cwd?: string;
}): void {
  const cwd = params.cwd ?? process.cwd();
  const dirtied = [...dirtyTrackedPaths({ cwd })].filter((path) => !params.before.has(path));
  if (dirtied.length === 0) return;
  let failed = false;
  $("git", ["restore", "--staged", "--worktree", "--", ...dirtied], {
    cwd,
    log: false,
    onError: (result) => {
      failed = true;
      log.warning(
        `» failed to restore ${dirtied.length} tracked file(s) modified by ${params.actor}: ${result.stderr.trim() || "(no stderr)"}`
      );
    },
  });
  if (failed) return;
  log.info(
    `» restored ${dirtied.length} tracked file(s) modified by ${params.actor}: ${dirtied.join(", ")}`
  );
}
