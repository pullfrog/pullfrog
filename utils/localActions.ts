import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { log } from "./cli.ts";
import { onExitSignal } from "./exitHandler.ts";
import { WORKING_TREE_GIT_ENV } from "./gitAuth.ts";
import { $ } from "./shell.ts";

const LOCAL_USES = /^\s*(?:-\s+)?uses:\s*["']?(\.\/[^\s"'#]*)/gm;

/** paths of every `uses: ./…` action the job's workflow reaches, nested ones and local reusable workflows included. */
function findLocalActions(params: { workspace: string; cwd: string }): string[] {
  const workflow = /^[^/]+\/[^/]+\/(.+?)@/.exec(process.env.GITHUB_WORKFLOW_REF ?? "")?.[1];
  if (!workflow) return [];
  const actions = new Set<string>();
  // the repo is under the workspace, not at its root, when the checkout step set a `path`
  const files = new Set([join(params.workspace, workflow), join(params.cwd, workflow)]);
  // a Set yields what is added while it is iterated, so nested references are followed to the end
  for (const file of files) {
    if (!existsSync(file)) continue;
    for (const match of readFileSync(file, "utf8").matchAll(LOCAL_USES)) {
      const path = join(params.workspace, match[1] ?? "");
      if (/\.ya?ml$/.test(path)) {
        files.add(path);
        continue;
      }
      const manifests = [join(path, "action.yml"), join(path, "action.yaml")];
      for (const manifest of manifests) files.add(manifest);
      // the directory of an action at the repo root is the whole checkout, the run's own files included
      for (const target of existsSync(join(path, ".git")) ? manifests : [path]) actions.add(target);
    }
  }
  return [...actions];
}

/**
 * puts the job's own `uses: ./…` actions back at the starting commit once the run ends: the runner
 * reads them from the workspace again for their post steps, and a PR's version there fails the
 * finished job or runs its own post script (#1699). see wiki/security.md.
 */
export function pinLocalActions(params: { cwd: string | undefined }): Disposable {
  const unpinned = { [Symbol.dispose]: () => {} };
  const cwd = params.cwd;
  const workspace = process.env.GITHUB_WORKSPACE;
  if (!cwd || !workspace) return unpinned;
  // an action an earlier step wrote into the workspace is in no commit, and no checkout replaces it
  const tracked = findLocalActions({ workspace, cwd }).filter((path) =>
    $("git", ["ls-files", "--", path], { cwd, log: false, onError: () => {} })
  );
  if (tracked.length === 0) return unpinned;

  const commit = $("git", ["rev-parse", "HEAD"], { cwd, log: false });
  const restore = () => {
    try {
      const changed = $("git", ["diff", "--name-only", commit, "--", ...tracked], {
        cwd,
        log: false,
      });
      if (!changed) return;
      // the index keeps the branch's version, so a later step that commits its own files does not revert it.
      // no hooks: the branch's `post-checkout` would run after the files are back and could change them
      const noHooks = ["-c", "core.hooksPath=/dev/null"];
      $("git", [...noHooks, "restore", `--source=${commit}`, "--worktree", "--", ...tracked], {
        cwd,
        log: false,
        env: WORKING_TREE_GIT_ENV,
      });
      log.info(
        `» restored the job's local actions to ${commit.slice(0, 7)}: ${changed.split("\n").join(", ")}`
      );
    } catch (err) {
      log.warning(
        `» could not restore the job's local actions: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };
  onExitSignal(restore);
  return { [Symbol.dispose]: restore };
}
