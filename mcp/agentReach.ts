import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ToolContext } from "./server.ts";

function isUnder(root: string, real: string): boolean {
  const rel = relative(realpathSync(root), real);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** the runner's command files, which the shell sees as an empty tmpfs and `/tmp` can hold on a self-hosted runner. */
function isRunnerCommandFile(real: string): boolean {
  const dir = join(process.env.RUNNER_TEMP ?? "", "_runner_file_commands");
  return existsSync(dir) && isUnder(dir, real);
}

/** a checkout, a file a tool handed over, or, on a run with a shell, a temp dir that shell reads anyway.
 * the run's tmpdir rather than `$TMPDIR`, which can be `$RUNNER_TEMP`, whose command files the shell never sees. */
function isReachable(ctx: ToolContext, real: string): boolean {
  const state = ctx.toolState;
  const handedOver = [
    ...state.handedOver,
    state.summaryFilePath,
    state.learningsFilePath,
    state.xrepoLearningsFilePath,
  ].filter((path): path is string => path !== undefined && existsSync(path));
  const roots = [
    ...[...state.repos.values()].map((repo) => repo.dir),
    ...(ctx.payload.shell === "disabled" ? [] : [ctx.tmpdir, "/tmp"].filter(existsSync)),
  ];
  return (
    handedOver.some((path) => realpathSync(path) === real) ||
    (roots.some((root) => isUnder(root, real)) && !isRunnerCommandFile(real))
  );
}

/** a checkout's `.git/config` (the native read deny), matched by inode so a case variant on a
 * case-insensitive volume (`.GIT/CONFIG`), a short name or a hard link cannot dodge it. */
function isGitConfig(ctx: ToolContext, fd: number): boolean {
  const opened = fstatSync(fd, { bigint: true });
  return [...ctx.toolState.repos.values()].some((repo) => {
    const config = statSync(join(repo.dir, ".git", "config"), {
      bigint: true,
      throwIfNoEntry: false,
    });
    return config?.dev === opened.dev && config.ino === opened.ino;
  });
}

/** the path `fd` is actually open on. on Linux it comes from the descriptor itself, so a symlink
 * swapped in after the check cannot redirect the read. */
export function openedPath(fd: number, real: string): string {
  return process.platform === "linux" ? readlinkSync(`/proc/self/fd/${fd}`) : real;
}

/**
 * the one rule for an MCP tool that reads a path the agent names. it runs in the action process,
 * which sees what the sandbox hides (`/proc/self/environ`, `/var/lib/pullfrog`), so it opens only
 * what the agent could read itself, checked on the descriptor. the caller closes `fd`.
 */
export function openAgentReadable(ctx: ToolContext, path: string): { fd: number; real: string } {
  const real = realpathSync(path);
  if (!isReachable(ctx, real)) {
    throw new Error(
      `${path} is out of reach: these tools read the checkouts (except .git/config), the files Pullfrog tools handed over and, on a run with a shell, /tmp and the run's tmpdir`
    );
  }
  const fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (openedPath(fd, real) !== real) throw new Error(`${path} changed while opening`);
    if (isGitConfig(ctx, fd))
      throw new Error(`${path} is out of reach: it is a checkout's .git/config`);
    return { fd, real };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
