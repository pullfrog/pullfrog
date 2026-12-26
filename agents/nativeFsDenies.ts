// Canonical native-FS-tool deny set shared by the OpenCode and Claude harnesses.
//
// The agent's NATIVE FS tools (Read/Write/Edit/Glob/Grep) run in the agent
// process OUTSIDE the bash mount-namespace sandbox (FS_MOUNTS in
// action/mcp/shell.ts), so they need an independent deny — without it a
// prompt-injected agent could plant a git filter or hook via the native edit
// tool, bypassing the shell sandbox entirely. See wiki/security.md "Native
// Tool Filesystem Sandbox".
//
// WRITES are denied across ALL of .git, READS only on .git/config:
//   - nothing legitimately WRITES under .git via native tools — real commits
//     go through the MCP git tools, which run in the action process OUTSIDE
//     this permission gate. so a blanket write-deny is free, and it robustly
//     covers every code-exec surface an enumerated list would miss:
//     .git/config, .git/config.worktree, .git/modules/*/config (all carry the
//     same core.hooksPath / clean+smudge filter / alias / credential.helper
//     exec vectors) plus .git/hooks/* and .git/info/attributes. the deny also
//     covers the `.git` gitfile itself and nested `*/.git` gitfiles (worktree /
//     submodule layouts), whose `gitdir:` pointer is the same exec surface.
//   - READS stay narrow (.git/config only) because over-blocking .git reads
//     would break legit native orientation reads (.git/HEAD, refs), and the
//     read threat is low — ASKPASS keeps live tokens out of .git/config.
//
// The two agents express denies differently, so the surfaces are encoded once
// here and formatted per-agent:
//   - OpenCode: worktree-relative patterns under the per-tool `read`/`edit`
//     permission keys (Wildcard dialect: `*` is regex `.*`, matching `/`
//     recursively). The `external_directory` gate can't restrict within-project
//     paths (it short-circuits inside the repo root via Instance.containsPath),
//     and the `grep`/`glob` permissions match the search pattern rather than a
//     filepath — so only `read` and `edit` can path-deny within the project.
//   - Claude: gitignore-style globs (`**` = recursive) per (tool, path) in
//     managed-settings `permissions.deny`.

import { pullfrogMcpName } from "../external.ts";

/** worktree-relative blanket WRITE deny for the entire `.git` tree, in
 * OpenCode Wildcard dialect (`*` compiles to regex `.*`, matching `/`
 * recursively — see packages/core/src/util/wildcard.ts). spread into the
 * `edit` ruleset after a `"*": "allow"` baseline — `evaluate` is
 * last-match-wins by key order, so the deny keys must follow the wildcard
 * allow.
 *
 * four patterns, because the root-anchored descendants glob only matches
 * paths under a root `.git` *directory* — it misses `.git` when it's a gitfile
 * (worktree / submodule layouts: a regular file whose `gitdir:` line redirects
 * git metadata) and misses nested gitfiles (a `.git` inside a subdirectory).
 * rewriting either pointer is the same code-exec surface (`core.hooksPath`,
 * clean/smudge filters, credential.helper) the blanket deny exists to seal, so
 * we cover the gitfile itself and any nested `.git` too. */
export const GIT_NATIVE_WRITE_DENY_OPENCODE: Record<string, "deny"> = {
  ".git": "deny",
  ".git/*": "deny",
  "*/.git": "deny",
  "*/.git/*": "deny",
};

/** worktree-relative narrow READ deny (`.git/config` only), in OpenCode
 * Wildcard dialect. spread into the `read` ruleset after the `"*": "allow"`
 * baseline. */
export const GIT_NATIVE_READ_DENY_OPENCODE: Record<string, "deny"> = {
  ".git/config": "deny",
};

/** native FS tools Claude exposes that can read or enumerate files. */
const CLAUDE_READ_TOOLS = ["Read", "Grep", "Glob"] as const;

/** Claude `permissions.deny` entries for the blanket `.git` WRITE deny —
 * mirrors {@link GIT_NATIVE_WRITE_DENY_OPENCODE}. `**` is recursive. the exact
 * `.git` entry plus the recursive-prefix gitfile entry cover the gitfile
 * pointer (root + nested) that the root-anchored descendants glob alone misses;
 * the recursive-prefix descendants entry covers nested gitdirs. */
export const GIT_NATIVE_WRITE_DENY_CLAUDE: string[] = [
  "Edit(.git)",
  "Edit(.git/**)",
  "Edit(**/.git)",
  "Edit(**/.git/**)",
];

/** Claude `permissions.deny` entries for the narrow `.git/config` READ deny,
 * one per read/enumerate tool — mirrors {@link GIT_NATIVE_READ_DENY_OPENCODE}. */
export const GIT_NATIVE_READ_DENY_CLAUDE: string[] = CLAUDE_READ_TOOLS.map(
  (tool) => `${tool}(.git/config)`
);

/** claude-code's native tools an ask keeps: the file tools and the web, as the run's own agent has. */
export const CLAUDE_ASK_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Edit",
  "Write",
  "NotebookEdit",
  "TodoWrite",
  "WebFetch",
  "WebSearch",
];
/** an ask's allow list. a Claude run's managed settings drop `--allowedTools`, so they carry it too. */
export const CLAUDE_ASK_ALLOW = [...CLAUDE_ASK_TOOLS, `mcp__${pullfrogMcpName}`];

/** the tools of every process outside the sandbox, first on its PATH (`narrowProcessPath` in action/utils/sandbox.ts). */
export const AGENT_BIN_DIR_RELPATH = "agent-bin" as const;

/** where OpenCode keeps the `rg` it downloads and runs, in both generations. relative to tmpdir. */
export const OPENCODE_BIN_DIR_RELPATH = ".cache/opencode/bin" as const;

/**
 * all the agent may write in the run's tmpdir, from its shell (`tempDirMounts` in
 * action/utils/sandbox.ts) or with its harness's own file tools. the tmpdir is every harness's HOME, so
 * the rest of it is what they load and run outside the sandbox, with the run's secrets in reach. an
 * allowlist, so a file a harness starts to read is covered without anyone naming it.
 */
export const AGENT_WRITABLE_TMPDIR_RELPATHS: readonly string[] = [
  "notes", // `notesDir` in action/utils/learnings.ts
  "xrepo", // secondary checkouts, action/mcp/xrepo.ts
  "codenav", // its cache and call log, action/utils/codenav.ts
  "gh-config", // action/mcp/gh.ts
  "git-tmp", // git's TMPDIR in action/utils/pathSandbox.ts
];

/**
 * what both harness gates judge a path by, as plain JS for their generated scripts. a harness checks the
 * path a tool names and the tool then follows any symlink in it, out where the sandbox's read-only binds
 * do not exist, so `realPath` follows them first. `isSealed` is the native tools' half of `tempDirMounts`.
 */
export function sealedPathSource(tmpdir: string): string {
  return String.raw`
import { readlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

function realPath(path) {
  const parent = dirname(path);
  if (parent === path) return path;
  const real = join(realPath(parent), basename(path));
  let target;
  try {
    target = readlinkSync(real);
  } catch {
    return real;
  }
  return realPath(resolve(dirname(real), target));
}

const realTarget = (cwd, path) => realPath(resolve(cwd, path.replace(/^~(?=\/|$)/, process.env.HOME ?? "~")));
// macOS opens a path in any letter case
const fold = (path) => (process.platform === "darwin" ? path.toLowerCase() : path);
const isInside = (root, path) => fold(path + "/").startsWith(fold(root + "/"));
const TMPDIR = realPath(${JSON.stringify(tmpdir)});
const WRITABLE = ${JSON.stringify(AGENT_WRITABLE_TMPDIR_RELPATHS)}.map((rel) => join(TMPDIR, rel));
const isSealed = (path) => isInside(TMPDIR, path) && !WRITABLE.some((dir) => isInside(dir, path));
`;
}
