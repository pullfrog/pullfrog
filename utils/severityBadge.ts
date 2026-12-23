/**
 * the pills a review draws, from pullfrog.com/badges. `align="absmiddle"` plus each image's
 * transparent bottom padding seats the pill on the text's cap band without growing the line. an email
 * client that drops SVG shows the PNG, and `<picture>` keeps GitHub from painting a muted background
 * behind an img given a height. see wiki/review-approval.md#severity-badges.
 */
function pill(name: string, alt: string): string {
  const src = `https://pullfrog.com/badges/${name}`;
  const height = name.endsWith("-heading") ? 19 : 16.5;
  return `<picture><source type="image/svg+xml" srcset="${src}.svg"><img align="absmiddle" height="${height}" alt="${alt}" src="${src}.png"></picture>`;
}

function severityPill(severity: string, variant: "" | "-heading"): string {
  return `<a href="https://pullfrog.com/docs/pr-reviews#severity">${pill(severity.toLowerCase() + variant, severity)}</a>`;
}

export const CLEAN_PILL = pill("clean", "✅");
export const WARN_PILL = pill("warn", "⚠️");

/**
 * the verdict markers the review prompt mandates as the first characters of a review body, each with
 * the pill it posts as. their presence is the cheapest reliable proof that a body is a real review
 * rather than a probe payload.
 */
const VERDICTS = [
  { marker: "> ✅", pill: CLEAN_PILL },
  { marker: "> ℹ️", pill: severityPill("P2", "") },
  { marker: "> [!IMPORTANT]", pill: severityPill("P1", "") },
  { marker: "> [!CAUTION]", pill: severityPill("P0", "") },
];
export const VERDICT_MARKERS = VERDICTS.map((v) => v.marker);

/** an inline comment's leading `**P0**` or `**P1**`, as its pill */
export function badgeInlineComment(body: string): string {
  return body.replace(/^\s*\*\*(P[01]):?\*\*:?/, (_, severity: string) =>
    severityPill(severity, "")
  );
}

/**
 * a review body with its opening verdict as a pill in a plain quote, alert box dropped, and the `P0`
 * or `P1` opening a `###` heading as a heading-size pill
 */
export function badgeReviewBody(body: string): string {
  const headed = body
    .trimStart()
    .replace(
      /^### \*{0,2}(P[01])\*{0,2}:? /gm,
      (_, severity: string) => `### ${severityPill(severity, "-heading")} `
    );
  const verdict = VERDICTS.find((v) => headed.startsWith(v.marker));
  if (!verdict) return headed;
  return `> ${verdict.pill} ${headed.slice(verdict.marker.length).replace(/^[\s>]+/, "")}`;
}
