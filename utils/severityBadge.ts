/**
 * draws a review's P0/P1 tags as pills from pullfrog.com/badges. `align="absmiddle"` plus each svg's
 * transparent bottom padding seats the pill on the text's cap band without growing the line; GitHub
 * strips `style` and paints a muted background behind an img given width or height. see
 * wiki/review-approval.md#severity-badges.
 */
function badge(severity: string, variant: "" | "-heading"): string {
  return `<a href="https://pullfrog.com/docs/pr-reviews#severity"><img align="absmiddle" alt="${severity}" src="https://pullfrog.com/badges/${severity.toLowerCase()}${variant}.svg"></a>`;
}

/** an inline comment's leading `**P0**` or `**P1**`, as its badge */
export function badgeInlineComment(body: string): string {
  return body.replace(/^\s*\*\*(P[01]):?\*\*:?/, (_, severity: string) => badge(severity, ""));
}

/** the `P0` or `P1` opening a `###` heading in a review body, as its heading-size badge */
export function badgeHeadings(body: string): string {
  return body.replace(
    /^### \*{0,2}(P[01])\*{0,2}:? /gm,
    (_, severity: string) => `### ${badge(severity, "-heading")} `
  );
}
