import { basename, dirname, isAbsolute, normalize, resolve } from "node:path";

export type DiffLineRange = {
  startLine: number;
  endLine: number;
};

export type DiffTocEntry = {
  filename: string;
  startLine: number;
  endLine: number;
};

export type DiffCoverageFileBreakdown = {
  filename: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  coveredLines: number;
  coveredRanges: DiffLineRange[];
  unreadRanges: DiffLineRange[];
};

export type DiffCoverageBreakdown = {
  totalLines: number;
  coveredLines: number;
  unreadLines: number;
  coveragePercent: number;
  coveredRanges: DiffLineRange[];
  unreadRanges: DiffLineRange[];
  files: DiffCoverageFileBreakdown[];
};

export type DiffCoverageState = {
  diffPath: string;
  /** the file's lines, to find which of them a shell command printed. */
  lines: string[];
  totalLines: number;
  tocEntries: DiffTocEntry[];
  coveredRanges: DiffLineRange[];
  coveragePreflightRan: boolean;
};

type ReadTarget = {
  path: string;
  offset?: number | undefined;
  limit?: number | undefined;
  startLine?: number | undefined;
  endLine?: number | undefined;
};

export function countLines(params: { content: string }): number {
  const content = params.content;
  if (content.length === 0) return 0;
  return content.split("\n").length;
}

export function parseDiffTocEntries(params: { toc: string }): DiffTocEntry[] {
  const lines = params.toc.split("\n");
  const entries: DiffTocEntry[] = [];
  // production TOC lines (see formatFilesWithLineNumbers in checkout.ts) append
  // ` · diff-<sha256>` so the agent has the GitHub "Files Changed" anchor
  // precomputed. accept that suffix optionally so we also parse the shorter
  // shape used in tests and in reviewComments.
  for (const line of lines) {
    const match = line.match(
      /^- (.+) (?:→|->) lines (\d+)-(\d+)(?: · diff-[0-9a-f]+)?(?: · generated)?$/
    );
    if (!match) continue;
    const startLine = Number.parseInt(match[2], 10);
    const endLine = Number.parseInt(match[3], 10);
    if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) continue;
    entries.push({ filename: match[1], startLine, endLine });
  }
  return entries;
}

/**
 * one entry per section of an incremental (range-diff) diff, which opens on an
 * `@@ <file>[: <function>]` hunk header or a `## <file>[ (new)] ##` file header,
 * either of which may be the only line naming its file.
 */
export function parseIncrementalDiffEntries(params: { content: string }): DiffTocEntry[] {
  const lines = params.content.split("\n");
  const entries: DiffTocEntry[] = [];
  for (const [index, line] of lines.entries()) {
    const match = line.match(/^@@ (.+)$|^[ +-]## (.+) ##$/);
    if (!match) continue;
    const previous = entries.at(-1);
    if (previous) previous.endLine = index;
    const filename = (match[1] ?? match[2]).replace(/(: | \().*$/, "");
    entries.push({ filename, startLine: index + 1, endLine: lines.length });
  }
  return entries;
}

export function createDiffCoverageState(params: {
  diffPath: string;
  content: string;
  tocEntries: DiffTocEntry[];
  previous?: DiffCoverageState | undefined;
}): DiffCoverageState {
  return {
    diffPath: params.diffPath,
    lines: params.content.split("\n"),
    totalLines: countLines({ content: params.content }),
    tocEntries: params.tocEntries,
    coveredRanges: [],
    // carry forward across checkout_pr refreshes so the nudge stays "once per
    // review session". coveredRanges are intentionally not carried because
    // line numbers are tied to the previous diff's content.
    coveragePreflightRan: params.previous?.coveragePreflightRan ?? false,
  };
}

/**
 * count a read of the tracked file: a read tool's line range, or the lines any other tool printed
 * from a call that names the file. codex has no read tool, and reads with `sed -n`, `nl | sed`,
 * `python3` slices and more, so what came out is what counts, not how the command asked for it.
 */
export function recordDiffReadFromToolUse(params: {
  state: DiffCoverageState | undefined;
  toolName: string;
  input: unknown;
  output?: string | undefined;
  cwd: string;
}): boolean {
  const state = params.state;
  if (!state) return false;
  const ranges = isReadTool(params.toolName)
    ? readToolRanges({ state, input: params.input, cwd: params.cwd })
    : printedRanges({ state, input: params.input, output: params.output });
  if (ranges.length === 0) return false;
  state.coveredRanges = mergeRangesList({ ranges: [...state.coveredRanges, ...ranges] });
  return true;
}

function readToolRanges(params: {
  state: DiffCoverageState;
  input: unknown;
  cwd: string;
}): DiffLineRange[] {
  const readTarget = extractReadTarget({ input: params.input });
  if (!readTarget) return [];
  const normalizedReadPath = normalizePath({ path: readTarget.path, cwd: params.cwd });
  if (normalizedReadPath !== normalize(params.state.diffPath)) return [];
  const range = resolveReadRange({
    totalLines: params.state.totalLines,
    offset: readTarget.offset,
    limit: readTarget.limit,
    startLine: readTarget.startLine,
    endLine: readTarget.endLine,
  });
  return range ? [range] : [];
}

/**
 * the runs of the file's lines in a tool's output. a run extends while the printed lines follow the
 * file, and counts where it fits longest: at its one place, or, when several places fit it equally
 * (a file the PR copies, a generated block that repeats), at each of them once it is `SHARED_RUN`
 * lines long, so a stray `}` counts nowhere. a run takes in the blank lines beside it, which a
 * trimmed output drops.
 */
function printedRanges(params: {
  state: DiffCoverageState;
  input: unknown;
  output: string | undefined;
}): DiffLineRange[] {
  const lines = params.state.lines;
  if (!params.output || !namesFile({ input: params.input, path: params.state.diffPath })) return [];
  const printed = params.output.replace(/\n$/, "").split("\n");
  const index = codeIndex({ lines });
  const ranges: DiffLineRange[] = [];
  let at = 0;
  while (at < printed.length) {
    const runs = placesFor({ printed: printed[at], lines, index }).map((anchor) =>
      runAt({ printed, lines, at, anchor })
    );
    const longest = Math.max(0, ...runs.map((run) => run.shown));
    const best = runs.filter((run) => run.shown === longest);
    if (best.length === 0 || (best.length > 1 && longest < SHARED_RUN)) {
      at++;
      continue;
    }
    for (const run of best) ranges.push({ startLine: run.first + 1, endLine: run.last + 1 });
    at = Math.max(...best.map((run) => run.next));
  }
  return ranges;
}

/** whether a call names the file, by its name or by a glob in its directory (`/tmp/x/*incremental.diff`). */
function namesFile(params: { input: unknown; path: string }): boolean {
  const input = JSON.stringify(params.input ?? null);
  const name = basename(params.path);
  if (input.includes(name)) return true;
  // a JSON-escaped newline or tab ends a word as a space would
  return input
    .replace(/\\[nt]/g, " ")
    .split(WORD_BREAK)
    .some(
      (word) =>
        /[*?]/.test(word) &&
        dirname(word) === dirname(params.path) &&
        globPattern(basename(word)).test(name)
    );
}

/** what ends a shell word; split on it rather than matching words, which backtracks quadratically on a long one. */
const WORD_BREAK = /[\s"'\\;|&<>()]+/;

function globPattern(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replaceAll("*", ".*").replaceAll("?", ".")}$`);
}

/** the printed lines a run must show before it counts at every place that fits it equally. */
const SHARED_RUN = 5;

/** the run a printed line starts at one line of the file, and the printed line after it. */
function runAt(params: { printed: string[]; lines: string[]; at: number; anchor: number }) {
  const fits = (offset: number) =>
    printedAs({
      printed: params.printed[params.at + offset],
      line: params.lines[params.anchor + offset],
    });
  let before = 0;
  while (params.at - before > 0 && params.anchor - before > 0 && fits(-before - 1)) before++;
  let after = 0;
  while (
    params.at + after + 1 < params.printed.length &&
    params.anchor + after + 1 < params.lines.length &&
    fits(after + 1)
  ) {
    after++;
  }
  const shown = params.printed
    .slice(params.at - before, params.at + after + 1)
    .filter((line) => line.trim()).length;
  let first = params.anchor - before;
  let last = params.anchor + after;
  while (first > 0 && !codeOf(params.lines[first - 1])) first--;
  while (last + 1 < params.lines.length && !codeOf(params.lines[last + 1])) last++;
  return { first, last, shown, next: params.at + after + 1 };
}

/** the `| old | new | ± |` gutter the formatted diff puts on each line. */
const DIFF_GUTTER = /\|[ \d]+\|[ \d]+\| [ +-] \| /;

/** a line's code, without its gutter. */
function codeOf(line: string): string {
  return (line.search(DIFF_GUTTER) === 0 ? line.replace(DIFF_GUTTER, "") : line).trim();
}

/** a line with each run of whitespace made one space, as `tr -s ' '` or `sed -E 's/ +/ /g'` print it. */
function squeeze(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** how much of a line keys it, so a line a `cut` shortened still finds its place. */
const KEY_LENGTH = 40;

/** built once per tracked file: a review reads the same diff dozens of times. */
const indexes = new WeakMap<string[], Map<string, number[]>>();

/** the lines of the file by the start of their code, and of a line that has a gutter by its start too. */
function codeIndex(params: { lines: string[] }): Map<string, number[]> {
  const cached = indexes.get(params.lines);
  if (cached) return cached;
  const index = new Map<string, number[]>();
  indexes.set(params.lines, index);
  for (const [line, text] of params.lines.entries()) {
    const code = codeOf(text);
    const keys = code === text.trim() ? [code] : [code, squeeze(text)];
    for (const key of keys.map((key) => key.slice(0, KEY_LENGTH)).filter(Boolean)) {
      const places = index.get(key);
      if (places) places.push(line);
      else index.set(key, [line]);
    }
  }
  return index;
}

/**
 * the most lines one key may find for a printed line to start a run there. a line found in more places,
 * like a `}`, joins a run a rarer line starts, which keeps a repetitive file from costing places × lines.
 */
const MAX_PLACES = 100;

function keyed(params: { index: Map<string, number[]>; key: string }): number[] {
  const places = params.index.get(params.key.slice(0, KEY_LENGTH)) ?? [];
  return places.length > MAX_PLACES ? [] : places;
}

/** the leading run of characters a command may print before a line's code: line numbers, `|`, `±`. */
const GUTTER = /^[\s|+\-\d,:]*/;

/**
 * the lines a printed line may show. one that kept the diff's gutter, past any prefix such as `rg -n`'s,
 * shows only its own line, so a `sed -n` print of a `}` names it. else its code, read from each point of
 * its gutter, finds the lines whose code it shows exactly, or failing those, the lines it shows part of.
 */
function placesFor(params: {
  printed: string;
  lines: string[];
  index: Map<string, number[]>;
}): number[] {
  const kept = params.printed.search(DIFF_GUTTER);
  if (kept >= 0) {
    const shown = squeeze(params.printed.slice(kept));
    return keyed({ index: params.index, key: shown }).filter((line) =>
      squeeze(params.lines[line]).startsWith(shown)
    );
  }
  const gutter = params.printed.match(GUTTER)?.[0].length ?? 0;
  const exact = new Set<number>();
  const partial = new Set<number>();
  for (let start = 0; start <= gutter; start++) {
    const code = params.printed.slice(start).trim();
    for (const line of keyed({ index: params.index, key: code })) {
      if (codeOf(params.lines[line]) === code) exact.add(line);
      else if (printedAs({ printed: params.printed, line: params.lines[line] })) partial.add(line);
    }
  }
  return exact.size ? [...exact] : [...partial];
}

/**
 * whether a printed line shows this line of the file: all of it, or the part a `cut` or a slice kept.
 * a blank one fits any line, since a `cut -c18-` blanks a short hunk header.
 */
function printedAs(params: { printed: string; line: string }): boolean {
  const printed = params.printed.trim();
  if (!printed || params.line.includes(printed)) return true;
  // one that kept the diff's gutter shows only its own line
  const kept = printed.search(DIFF_GUTTER);
  if (kept >= 0) return squeeze(params.line).startsWith(squeeze(printed.slice(kept)));
  // a reformatted gutter (`12,13 + code`): compare what is left, and a code of digits and signs alike
  const shown = printed.replace(GUTTER, "");
  return shown ? params.line.includes(shown) : !codeOf(params.line).replace(GUTTER, "");
}

export function getDiffCoverageBreakdown(params: {
  state: DiffCoverageState;
}): DiffCoverageBreakdown {
  const state = params.state;
  const coveredRanges = mergeRangesList({ ranges: state.coveredRanges });
  const unreadRanges = invertRanges({ totalLines: state.totalLines, coveredRanges });
  const coveredLines = countLinesInRanges({ ranges: coveredRanges });
  const unreadLines = Math.max(0, state.totalLines - coveredLines);
  const coveragePercent = state.totalLines
    ? Number(((coveredLines / state.totalLines) * 100).toFixed(2))
    : 100;

  const files: DiffCoverageFileBreakdown[] = [];
  for (const entry of state.tocEntries) {
    const fileRange: DiffLineRange = { startLine: entry.startLine, endLine: entry.endLine };
    const coveredInFile = intersectRangesWithRange({ ranges: coveredRanges, target: fileRange });
    const unreadInFile = intersectRangesWithRange({ ranges: unreadRanges, target: fileRange });
    const totalFileLines = Math.max(0, entry.endLine - entry.startLine + 1);
    const fileCoveredLines = countLinesInRanges({ ranges: coveredInFile });
    files.push({
      filename: entry.filename,
      startLine: entry.startLine,
      endLine: entry.endLine,
      totalLines: totalFileLines,
      coveredLines: fileCoveredLines,
      coveredRanges: coveredInFile,
      unreadRanges: unreadInFile,
    });
  }

  return {
    totalLines: state.totalLines,
    coveredLines,
    unreadLines,
    coveragePercent,
    coveredRanges,
    unreadRanges,
    files,
  };
}

function isReadTool(toolName: string): boolean {
  const lower = toolName.toLowerCase();
  if (lower === "read" || lower === "readfile") return true;
  if (lower.endsWith(".read") || lower.endsWith(".readfile")) return true;
  return false;
}

function extractReadTarget(params: { input: unknown }): ReadTarget | null {
  const inputRecord = asRecord(params.input);
  if (!inputRecord) return null;

  const direct = extractReadTargetFromRecord({ record: inputRecord });
  if (direct) return direct;

  const nestedCandidates = [inputRecord.args, inputRecord.params, inputRecord.input];
  for (const candidate of nestedCandidates) {
    const nestedRecord = asRecord(candidate);
    if (!nestedRecord) continue;
    const nested = extractReadTargetFromRecord({ record: nestedRecord });
    if (nested) return nested;
  }

  return null;
}

function extractReadTargetFromRecord(params: {
  record: Record<string, unknown>;
}): ReadTarget | null {
  const record = params.record;
  const pathValue =
    readString({ value: record.path }) ??
    readString({ value: record.file_path }) ??
    readString({ value: record.filePath }) ??
    readString({ value: record.filepath }) ??
    readString({ value: record.file }) ??
    readString({ value: record.target_file });

  if (!pathValue) return null;

  const offset = readNumber({ value: record.offset });
  const limit = readNumber({ value: record.limit });
  const startLine =
    readNumber({ value: record.start_line }) ??
    readNumber({ value: record.startLine }) ??
    readNumber({ value: record.line_start });
  const endLine =
    readNumber({ value: record.end_line }) ??
    readNumber({ value: record.endLine }) ??
    readNumber({ value: record.line_end });

  return { path: pathValue, offset, limit, startLine, endLine };
}

function resolveReadRange(params: {
  totalLines: number;
  offset?: number | undefined;
  limit?: number | undefined;
  startLine?: number | undefined;
  endLine?: number | undefined;
}): DiffLineRange | null {
  const totalLines = params.totalLines;
  if (totalLines <= 0) return null;

  if (params.startLine !== undefined || params.endLine !== undefined) {
    const rawStart = params.startLine ?? 1;
    const rawEnd = params.endLine ?? totalLines;
    const startLine = clampLine({ value: rawStart, totalLines });
    const endLine = clampLine({ value: rawEnd, totalLines });
    if (endLine < startLine) return null;
    return { startLine, endLine };
  }

  let startLine = 1;
  if (params.offset !== undefined) {
    if (params.offset >= 0) {
      // every read tool counts lines from 1 (OpenCode since its #13198); 0 means the first line too
      const normalizedOffset = params.offset === 0 ? 1 : params.offset;
      startLine = clampLine({ value: normalizedOffset, totalLines });
    } else {
      startLine = clampLine({ value: totalLines + params.offset + 1, totalLines });
    }
  }

  let endLine = totalLines;
  if (params.limit !== undefined) {
    if (params.limit <= 0) return null;
    endLine = clampLine({ value: startLine + params.limit - 1, totalLines });
  }

  if (endLine < startLine) return null;
  return { startLine, endLine };
}

function normalizePath(params: { path: string; cwd: string }): string {
  if (isAbsolute(params.path)) return normalize(params.path);
  return normalize(resolve(params.cwd, params.path));
}

function mergeRangesList(params: { ranges: DiffLineRange[] }): DiffLineRange[] {
  if (params.ranges.length === 0) return [];
  const sorted = [...params.ranges].sort((a, b) => a.startLine - b.startLine);
  const merged: DiffLineRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (!last) {
      merged.push({ startLine: range.startLine, endLine: range.endLine });
      continue;
    }
    if (range.startLine <= last.endLine + 1) {
      if (range.endLine > last.endLine) {
        last.endLine = range.endLine;
      }
      continue;
    }
    merged.push({ startLine: range.startLine, endLine: range.endLine });
  }
  return merged;
}

function invertRanges(params: {
  totalLines: number;
  coveredRanges: DiffLineRange[];
}): DiffLineRange[] {
  if (params.totalLines <= 0) return [];
  if (params.coveredRanges.length === 0) {
    return [{ startLine: 1, endLine: params.totalLines }];
  }

  const unread: DiffLineRange[] = [];
  let cursor = 1;
  for (const range of params.coveredRanges) {
    if (cursor < range.startLine) {
      unread.push({ startLine: cursor, endLine: range.startLine - 1 });
    }
    cursor = Math.max(cursor, range.endLine + 1);
  }
  if (cursor <= params.totalLines) {
    unread.push({ startLine: cursor, endLine: params.totalLines });
  }
  return unread;
}

function intersectRangesWithRange(params: {
  ranges: DiffLineRange[];
  target: DiffLineRange;
}): DiffLineRange[] {
  const intersections: DiffLineRange[] = [];
  for (const range of params.ranges) {
    if (range.endLine < params.target.startLine) continue;
    if (range.startLine > params.target.endLine) continue;
    const startLine = Math.max(range.startLine, params.target.startLine);
    const endLine = Math.min(range.endLine, params.target.endLine);
    if (endLine >= startLine) {
      intersections.push({ startLine, endLine });
    }
  }
  return intersections;
}

export function countLinesInRanges(params: { ranges: DiffLineRange[] }): number {
  let total = 0;
  for (const range of params.ranges) {
    total += range.endLine - range.startLine + 1;
  }
  return total;
}

function clampLine(params: { value: number; totalLines: number }): number {
  if (params.value < 1) return 1;
  if (params.value > params.totalLines) return params.totalLines;
  return params.value;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value));
}

function readString(params: { value: unknown }): string | undefined {
  if (typeof params.value === "string") return params.value;
  return undefined;
}

function readNumber(params: { value: unknown }): number | undefined {
  if (typeof params.value === "number" && Number.isFinite(params.value)) return params.value;
  if (typeof params.value === "string") {
    const parsed = Number.parseInt(params.value, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}
