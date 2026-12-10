/** anchored: a changed line can itself contain `@@ -1 +1 @@`, as any diff of a patch file does. */
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export type PatchLine =
  | {
      kind: "hunk";
      text: string;
      oldStart: number;
      oldCount: number;
      newStart: number;
      newCount: number;
    }
  | { kind: "added" | "removed" | "context"; text: string; oldLine: number; newLine: number }
  | { kind: "meta"; text: string };

/**
 * the lines of a unified diff (a GitHub file `patch` or a review comment's `diff_hunk`), each with
 * the line numbers it sits at. a hunk's lines are counted against its header, so
 * `\ No newline at end of file` and anything outside a hunk are `meta` and move no line number.
 */
export function parsePatch(patch: string): PatchLine[] {
  const lines: PatchLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const text of patch.split("\n")) {
    const header = text.match(HUNK_HEADER);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[3]);
      oldLeft = Number(header[2] ?? 1);
      newLeft = Number(header[4] ?? 1);
      lines.push({
        kind: "hunk",
        text,
        oldStart: oldLine,
        oldCount: oldLeft,
        newStart: newLine,
        newCount: newLeft,
      });
      continue;
    }
    const kind = lineKind({ text, oldLeft, newLeft });
    if (kind === "meta") {
      lines.push({ kind, text });
      continue;
    }
    lines.push({ kind, text, oldLine, newLine });
    if (kind !== "added") {
      oldLine++;
      oldLeft--;
    }
    if (kind !== "removed") {
      newLine++;
      newLeft--;
    }
  }
  return lines;
}

/** an empty line inside a hunk is a blank context line whose leading space was dropped. */
function lineKind(params: { text: string; oldLeft: number; newLeft: number }) {
  const marker = params.text[0] ?? " ";
  if (marker === "+" && params.newLeft > 0) return "added";
  if (marker === "-" && params.oldLeft > 0) return "removed";
  if (marker === " " && params.oldLeft > 0 && params.newLeft > 0) return "context";
  return "meta";
}
