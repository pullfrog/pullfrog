// LLMs sometimes double-escape JSON strings, producing literal \n \t \"
// instead of actual newline/tab/quote characters.
// detected when the string contains literal \n but no actual newlines.

/** an inline code span. a double-escaped fence sits on one line too, so three backticks never open one. */
const INLINE_CODE = /(?<!`)(`{1,2})(?!`).*?(?<!`)\1(?!`)/g;

export function fixDoubleEscapedString(str: string): string {
  // a `\n` only inside code is code quoting an escape, as in a one-line `split('\n')` comment
  if (!str.includes("\n") && str.replace(INLINE_CODE, "").includes("\\n")) {
    return str.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"');
  }
  return str;
}
