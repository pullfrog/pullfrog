/**
 * The `severityfrog` subagent: a cold second rating of a review's blocking findings, from their text
 * alone. A reviewer that has traced a bug rates it by how bad it is; a rater that sees only the
 * finding and the rubric rates it by how it is reached, which is what the rubric asks. Registered only
 * on runs the `severity-check` rollout drew; see wiki/prompt.md.
 */

export const SEVERITY_RATER_NAME = "severityfrog";

export const SEVERITY_RATER_DESCRIPTION =
  "Rates review findings P0, P1 or P2 from their text alone, by the review severity rubric. Uses no tools.";

/** the rubric every review rates by, and the one the rater applies cold */
export const SEVERITY_RUBRIC = `**Severity.** Rate every finding by how it is reached, not by how bad it would be:

- **P0**: normal use loses data, exposes it to the wrong user, moves money wrongly, or breaks the product for everyone.
- **P1**: a bug the change's main path hits: its default setup, the case it was written for (its typical input, not every input it accepts), or an everyday user or operator action.
- **P2**: everything else worth fixing, however bad the outcome: any failure that needs a particular trigger (a less common input, type or code shape, a second instance or a large count, a boundary value, a timezone or DST change, an unusual order of actions, concurrent writes or load, a non-default setting, a provider outage, a malformed request, a deploy mid-request), and stale state the next refresh or retry corrects. The exception is a security hole that anyone the code admits can trigger on purpose (a missing authorization check, an injection, a URL or path the caller controls): rate it by what it grants. Dev, CI and tooling code is at most P1.`;

export const SEVERITY_RATER_PROMPT = `You rate the severity of findings a pull request reviewer has already verified. You get the pull request's title and the findings, numbered. Rate each from its text with this rubric:

${SEVERITY_RUBRIC}

Use no tools: read no files, diffs or code, and run nothing. Reply with one line per finding: its number, the severity (P0, P1 or P2), a colon, and one short sentence saying why.`;
