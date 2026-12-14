import { execFileSync } from "node:child_process";
import {
  closeSync,
  linkSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openAgentReadable } from "./agentReach.ts";
import type { ToolContext } from "./server.ts";

const dirs: string[] = [];
/** a pre-push hook's GIT_DIR would point `git init` at this repo's own config, and make it bare */
const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter((entry) => !entry[0].startsWith("GIT_"))
);

function scratch(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(shell: ToolContext["payload"]["shell"]) {
  const repo = scratch("reach-repo-");
  execFileSync("git", ["init", "-q", repo], { env: gitEnv });
  writeFileSync(join(repo, "README.md"), "hello\n");
  const handedOver = join(scratch("reach-handed-"), "diff.txt");
  writeFileSync(handedOver, "diff\n");
  const ctx = {
    payload: { shell },
    tmpdir: scratch("reach-run-"),
    toolState: { repos: new Map([["primary", { dir: repo }]]), handedOver: new Set([handedOver]) },
  } as unknown as ToolContext;
  return { ctx, repo, handedOver };
}

function readable(ctx: ToolContext, path: string): boolean {
  try {
    closeSync(openAgentReadable(ctx, path).fd);
    return true;
  } catch {
    return false;
  }
}

describe("openAgentReadable", () => {
  it("opens a checkout file and a handed-over file", () => {
    const run = setup("disabled");
    expect(readable(run.ctx, join(run.repo, "README.md"))).toBe(true);
    expect(readable(run.ctx, run.handedOver)).toBe(true);
  });

  it("refuses .git/config, by name or through a hard link", () => {
    const run = setup("restricted");
    const config = join(run.repo, ".git", "config");
    expect(readable(run.ctx, config)).toBe(false);
    linkSync(config, join(run.repo, "innocent.txt"));
    expect(readable(run.ctx, join(run.repo, "innocent.txt"))).toBe(false);
  });

  it("refuses a checkout symlink to a file outside every root", () => {
    const run = setup("restricted");
    symlinkSync("/etc/hosts", join(run.repo, "hosts"));
    expect(readable(run.ctx, join(run.repo, "hosts"))).toBe(false);
  });

  it("opens a file in the run's tmpdir only on a run with a shell", () => {
    for (const shell of ["restricted", "disabled"] as const) {
      const run = setup(shell);
      const shot = join(run.ctx.tmpdir, "shot.png");
      writeFileSync(shot, "png");
      expect(readable(run.ctx, shot)).toBe(shell === "restricted");
    }
  });
});
