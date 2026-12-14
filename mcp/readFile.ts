import { closeSync, fstatSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type } from "arktype";
import { primaryRepoState } from "../toolState.ts";
import { openAgentReadable } from "./agentReach.ts";
import type { ToolContext } from "./server.ts";
import { execute, tool } from "./shared.ts";

const DEFAULT_LINES = 2000;
const MAX_CHARS = 100_000;

export const ReadFile = type({
  path: type.string.describe("absolute, or relative to the primary checkout"),
  "offset?": type("number.integer >= 1").describe("first line to return, 1-based (default 1)"),
  "limit?": type("number.integer >= 1").describe(`lines to return (default ${DEFAULT_LINES})`),
});

function numberLines(params: { text: string; offset: number; limit: number }) {
  const lines = params.text.replace(/\n$/, "").split("\n");
  const start = params.offset - 1;
  let content = "";
  let end = start;
  for (const line of lines.slice(start, start + params.limit)) {
    const next = `${end + 1}\t${line}\n`;
    if (content && content.length + next.length > MAX_CHARS) break;
    content += next.length > MAX_CHARS ? `${next.slice(0, MAX_CHARS)} [line truncated]\n` : next;
    end++;
  }
  return { totalLines: lines.length, startLine: params.offset, endLine: end, content };
}

/**
 * codex has no native read tool, so without the MCP shell it could not open a file at all
 * (#1623). reach is the checkouts plus what Pullfrog's own tools wrote for it — never the rest
 * of the tmpdir (askpass codes, the codex home) or anything else the action process can see.
 */
export function ReadFileTool(ctx: ToolContext) {
  return tool({
    name: "read_file",
    description:
      "Read a file (numbered lines) or list a directory. Reaches the repository checkouts and the " +
      "files Pullfrog tools hand you (diffs, CI logs, review threads, the summary and learnings files).",
    parameters: ReadFile,
    execute: execute(async (params) => {
      const requested = resolve(primaryRepoState(ctx.toolState).dir, params.path);
      const opened = openAgentReadable(ctx, requested);
      const fd = opened.fd;
      const real = opened.real;
      try {
        if (fstatSync(fd).isDirectory()) {
          // listed through the descriptor on Linux, so a swap after the check is not followed
          const entries = readdirSync(process.platform === "linux" ? `/proc/self/fd/${fd}` : real, {
            withFileTypes: true,
          });
          return {
            path: real,
            entries: entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)),
          };
        }
        const bytes = readFileSync(fd);
        if (bytes.subarray(0, 8000).includes(0)) throw new Error(`${params.path} is a binary file`);
        return {
          path: real,
          ...numberLines({
            text: bytes.toString("utf8"),
            offset: params.offset ?? 1,
            limit: params.limit ?? DEFAULT_LINES,
          }),
        };
      } finally {
        closeSync(fd);
      }
    }),
  });
}
