import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  openSync,
  readFileSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import { type } from "arktype";
import { LEARNINGS_BUDGET, notesDir } from "../utils/learnings.ts";
import { openedPath } from "./agentReach.ts";
import type { ToolContext } from "./server.ts";
import { execute, tool } from "./shared.ts";

export const EditNotesFile = type({
  path: type.string.describe("the summary or learnings file's path, as the instructions give it"),
  old: type.string.describe(
    "text that occurs exactly once in the file, to replace; the whole file to rewrite it, or empty to append"
  ),
  new: type.string.describe("the text to put in its place"),
});

/** `new` in place of the one occurrence of `old`, or appended when `old` is empty. */
function replaceOnce(params: { text: string; old: string; new: string }): string {
  if (!params.old) return params.text + params.new;
  const at = params.text.indexOf(params.old);
  if (at < 0) throw new Error("`old` does not occur in the file");
  if (params.text.includes(params.old, at + 1)) {
    throw new Error("`old` occurs more than once in the file: include more of the text around it");
  }
  return params.text.slice(0, at) + params.new + params.text.slice(at + params.old.length);
}

/**
 * how codex edits the PR summary and learnings files: GPT-6.2 Astra declined every write through
 * the MCP shell under codex's read-only sandbox, however the prompt explained it (#1791). this runs
 * as the action, outside the shell's sandbox, so it opens only those files, never through a link,
 * in the notes directory as it resolved before the agent started.
 */
export function EditNotesFileTool(ctx: ToolContext) {
  const dir = notesDir(realpathSync(ctx.tmpdir));
  return tool({
    name: "edit_notes_file",
    mutates: true,
    description:
      "Replace one exact passage of the PR summary or a learnings file, or append to it.",
    parameters: EditNotesFile,
    execute: execute(async (params) => {
      const state = ctx.toolState;
      const files = [state.summaryFilePath, state.learningsFilePath, state.xrepoLearningsFilePath];
      if (!files.includes(params.path)) {
        throw new Error(`${params.path} is not this run's summary or learnings file`);
      }
      const fd = openSync(
        params.path,
        constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      try {
        const stat = fstatSync(fd);
        const expected = join(dir, basename(params.path));
        if (
          openedPath(fd, realpathSync(params.path)) !== expected ||
          !stat.isFile() ||
          stat.nlink !== 1
        ) {
          throw new Error(`${params.path} is no longer the file Pullfrog seeded`);
        }
        const current = readFileSync(fd, "utf8");
        const text = replaceOnce({ text: current, old: params.old, new: params.new });
        // the reflection that cuts an over-budget file adds nothing: one appended its rewrite beside the original
        const cutting =
          params.path === state.learningsFilePath &&
          state.learningsReflected &&
          (state.learningsSeed?.length ?? 0) > LEARNINGS_BUDGET;
        if (cutting && current.length > LEARNINGS_BUDGET && text.length > current.length) {
          throw new Error(
            `the learnings file is over its ${LEARNINGS_BUDGET}-char budget, so an edit may only shorten it: to rewrite it, pass the whole file as \`old\``
          );
        }
        ftruncateSync(fd);
        writeSync(fd, text, 0);
      } finally {
        closeSync(fd);
      }
      return { edited: params.path };
    }),
  });
}
