import type { RestEndpointMethodTypes } from "@octokit/rest";
import * as yes from "yes";
import { addFooter } from "../mcp/comment.ts";
import { fetchPermissionLevel } from "../mcp/reviewComments.ts";
import type { ToolContext } from "../mcp/server.ts";
import { log } from "./cli.ts";
import { createOctokit } from "./github.ts";
import { isPullfrog } from "./isPullfrog.ts";
import { retryTransientOctokit } from "./isTransientNetworkError.ts";
import { countOutstandingPullfrogThreads } from "./outstandingThreads.ts";
import { redactSecrets } from "./secretCommands.ts";
import { CLEAN_PILL, WARN_PILL } from "./severityBadge.ts";

/** narrow view of a PR review — the only fields the blocking-verdict logic reads. */
type ReviewVerdict = { user: { login: string } | null; state: string; body: string };

type PullRequest = RestEndpointMethodTypes["pulls"]["get"]["response"]["data"];

/**
 * true when some non-Pullfrog reviewer's latest binding verdict is
 * CHANGES_REQUESTED. GitHub returns reviews in chronological order; a later
 * APPROVED or DISMISSED from the same reviewer clears an earlier
 * CHANGES_REQUESTED, and COMMENTED/PENDING never change standing. pure so the
 * blocking-verdict logic is inspectable without the merge round-trip. still
 * load-bearing on a CI-only-protected repo, which won't otherwise honor a human
 * CHANGES_REQUESTED as a required review.
 */
function hasBlockingHumanReview(reviews: ReviewVerdict[]): boolean {
  const latestByReviewer = new Map<string, "APPROVED" | "CHANGES_REQUESTED">();
  for (const review of reviews) {
    const login = review.user?.login;
    if (!login || isPullfrog(login)) continue;
    if (review.state === "APPROVED" || review.state === "CHANGES_REQUESTED") {
      latestByReviewer.set(login, review.state);
    } else if (review.state === "DISMISSED") {
      latestByReviewer.delete(login);
    }
  }
  for (const state of latestByReviewer.values()) {
    if (state === "CHANGES_REQUESTED") return true;
  }
  return false;
}

/**
 * whether Pullfrog's last word on the PR is an approval. an objection normally posts as a comment,
 * and so does a thread reply, which GitHub files as a review with no body.
 */
function isApprovalStanding(reviews: ReviewVerdict[]): boolean {
  const last = reviews.findLast(
    (review) => isPullfrog(review.user?.login) && (review.state !== "COMMENTED" || review.body)
  );
  return last?.state === "APPROVED";
}

/**
 * whether the merge changes a workflow file. GitHub lists at most 3,000 of a PR's files, so a
 * longer PR counts as one that does.
 */
async function changesWorkflows(ctx: ToolContext, pr: PullRequest): Promise<boolean> {
  const files = await ctx.octokit.paginate(ctx.octokit.rest.pulls.listFiles, {
    owner: ctx.repo.owner,
    repo: ctx.repo.name,
    pull_number: pr.number,
    per_page: 100,
  });
  const paths = files.flatMap((file) => [file.filename, file.previous_filename ?? ""]);
  return (
    files.length < pr.changed_files || paths.some((path) => path.startsWith(".github/workflows/"))
  );
}

/**
 * whether the PR's branch belongs to someone who can push here. on a branch of this repo they must,
 * Dependabot's included. a fork's owner is looked up, not the PR's author: a maintainer can open a
 * PR from an outsider's fork, and the outsider can still push to it.
 */
async function isTeamPr(ctx: ToolContext, pr: PullRequest): Promise<boolean> {
  if (!pr.head.repo) return false;
  if (pr.head.repo.id === pr.base.repo.id) return true;
  const permission = await fetchPermissionLevel(
    { owner: ctx.repo.owner, name: ctx.repo.name, username: pr.head.repo.owner.login },
    { octokit: ctx.octokit }
  );
  return permission === "admin" || permission === "write";
}

const ENABLE_AUTO_MERGE = /* GraphQL */ `
  mutation ($pullRequestId: ID!, $headSha: GitObjectID!) {
    enablePullRequestAutoMerge(input: {
      pullRequestId: $pullRequestId
      mergeMethod: SQUASH
      expectedHeadOid: $headSha
    }) { clientMutationId }
  }`;

const LAST_AUTO_MERGE_SWITCH = /* GraphQL */ `
  query ($pullRequestId: ID!) {
    node(id: $pullRequestId) {
      ... on PullRequest {
        timelineItems(last: 1, itemTypes: [
          AUTO_MERGE_ENABLED_EVENT, AUTO_SQUASH_ENABLED_EVENT, AUTO_REBASE_ENABLED_EVENT, AUTO_MERGE_DISABLED_EVENT
        ]) { nodes { ... on AutoMergeDisabledEvent { reasonCode disabler { login } } } }
      }
    }
  }`;

type LastAutoMergeSwitch = {
  node: {
    timelineItems: { nodes: { reasonCode?: string | null; disabler?: { login: string } | null }[] };
  };
};

/**
 * whether someone else switched the PR's auto-merge off and nobody has switched it on since.
 * GitHub switching it off itself, as when the PR becomes a draft, carries another reason code.
 */
async function isSwitchedOff(ctx: ToolContext, pr: PullRequest): Promise<boolean> {
  const response = await ctx.octokit.graphql<LastAutoMergeSwitch>(LAST_AUTO_MERGE_SWITCH, {
    pullRequestId: pr.node_id,
  });
  const last = response.node.timelineItems.nodes[0];
  return last?.reasonCode === "manually_disabled" && !isPullfrog(last.disabler?.login);
}

/**
 * GitHub 422 `Pull request is in clean status` — nothing left for native
 * auto-merge to wait on, so the PR is immediately mergeable → merge directly.
 * `unstable status` is the same for every required check: only checks that are
 * not required are pending or failing, and GitHub allows the merge (#1533).
 */
const isAlreadyMergeable = (error: unknown): boolean =>
  error instanceof Error && /(clean|unstable) status/i.test(error.message);

/** the enable call's refusal on a base branch with no protection rules. */
const isUnprotectedBase = (error: unknown): boolean =>
  error instanceof Error && /protected branch rules not configured/i.test(error.message);

/**
 * GitHub rejects `enablePullRequestAutoMerge` when `expectedHeadOid` no longer
 * matches the head — a commit landed in the read→enable window, so we'd arm a
 * head we never reviewed. benign: the same "don't merge an unreviewed head"
 * outcome the direct-merge 409 guards, not a failure. it surfaces as a GraphQL
 * error (HTTP 200, no `.status`), so the caller's status===409 quieting can't
 * see it — classify it here as a skip.
 */
const isHeadChanged = (error: unknown): boolean =>
  error instanceof Error && /head has changed|expected head/i.test(error.message);

/**
 * GitHub rejects `enablePullRequestAutoMerge` with "Auto merge is not allowed
 * for this repository" when the repo-level `Allow auto-merge` setting is off
 * (Settings > General > Pull Requests, off by default). not the `clean status`
 * 422, so it would otherwise surface only as a server-side warn — classify it so
 * the caller can post an actionable PR comment instead.
 */
const isAutoMergeDisallowed = (error: unknown): boolean =>
  error instanceof Error && /not allowed/i.test(error.message);

/**
 * attributable audit comment carrying the standard Pullfrog run footer.
 * best-effort — a failure must not undo the merge/enable or surface as a run error.
 */
async function comment(ctx: ToolContext, body: string): Promise<void> {
  const pullNumber = ctx.payload.event.issue_number;
  if (typeof pullNumber !== "number") return;
  await ctx.octokit.rest.issues
    .createComment({
      owner: ctx.repo.owner,
      repo: ctx.repo.name,
      issue_number: pullNumber,
      body: addFooter(ctx, body),
    })
    .catch((err) => log.debug(`autoMerge comment failed: ${err}`));
}

/**
 * a comment on what an approval led to, unless the PR already carries it: every push to a PR is
 * approved again, and ends the same way.
 */
async function commentOnce(ctx: ToolContext, body: string): Promise<void> {
  const pullNumber = ctx.payload.event.issue_number;
  if (typeof pullNumber !== "number") return;
  const comments = await ctx.octokit
    .paginate(ctx.octokit.rest.issues.listComments, {
      owner: ctx.repo.owner,
      repo: ctx.repo.name,
      issue_number: pullNumber,
      per_page: 100,
    })
    .catch(() => []);
  if (comments.some((posted) => isPullfrog(posted.user?.login) && posted.body?.startsWith(body))) {
    log.debug("autoMerge comment already on the PR");
    return;
  }
  await comment(ctx, body);
}

/**
 * a handoff that threw leaves an approved PR open, so the PR says why, not only the run log. a 409
 * is the direct merge losing to a commit that landed mid-merge: the expected "don't merge", and
 * that commit gets its own review.
 */
export async function reportAutoMergeFailure(ctx: ToolContext, error: unknown): Promise<void> {
  if (typeof error === "object" && error !== null && "status" in error && error.status === 409) {
    log.debug(`auto-merge skipped (head moved): ${error}`);
    return;
  }
  log.warning(`auto-merge failed: ${error}`);
  // GitHub's own words, without the heading and docs link octokit wraps around them
  const reason = (error instanceof Error ? error.message : String(error))
    .replace(/^Request failed due to following response errors:\s*- /, "")
    .replace(/ - https:\/\/docs\.github\.com\S*$/, "");
  await commentOnce(ctx, `> ${WARN_PILL} Approved, but not merged: ${redactSecrets(reason)}`);
}

/**
 * Run-end lifecycle action: hand any PR this run mechanically approved on its
 * current head to GitHub's NATIVE auto-merge — Pullfrog acting as a full repo
 * maintainer, contributor PRs included. There is deliberately NO agent-callable
 * merge tool — the merge is a deterministic consequence of the recorded approval
 * verdict, so a prompt-injected agent has no merge surface to reach for.
 *
 * Native auto-merge waits for all REQUIRED checks + reviews (un-fakeable by a
 * fork), respects the human veto via branch protection, and requires branch
 * protection to exist. We keep only the Pullfrog-specific pre-gates GitHub can't
 * express: armed toggles, approved-THIS-head, zero outstanding Pullfrog threads,
 * no human CHANGES_REQUESTED. Best-effort — the caller wraps this in `.catch`,
 * and a merge/comment failure can never flip the run's outcome.
 *
 * The invariant (all must hold):
 *   1. `ctx.autoMergeEnabled` — the per-repo toggle ANDed with the global
 *      `isAutonomousMaintenanceEnabled()` kill switch, server-side (run-context).
 *   2. `ctx.prApproveEnabled` — cannot auto-merge what it may not approve.
 *   3. this run recorded an APPROVE verdict (`toolState.approval.wouldApprove`), or declared its
 *      commits need no review (`toolState.noReviewNeededSha`) while Pullfrog's approval stands.
 *   4. the PR is open and not a draft.
 *   5. the sha of that verdict is the current head — approved THIS head.
 *   6. `countOutstandingPullfrogThreads === 0` — re-queried at merge time.
 *   7. no un-dismissed human CHANGES_REQUESTED at handoff.
 *   8. nobody else switched the PR's auto-merge off (`isSwitchedOff`).
 *   9. a PR that changes a workflow file is the team's own (`isTeamPr`).
 * The remaining wait-for-required-checks + wait-for-required-reviews semantics
 * are GitHub's, via native auto-merge and branch protection.
 */
export async function autoMergeAfterApprove(ctx: ToolContext): Promise<void> {
  if (!ctx.autoMergeEnabled) return;
  if (!ctx.prApproveEnabled) return;

  const approval = ctx.toolState.approval;
  // a verdict GitHub refused to post is not an approval to merge on (#1644)
  if (approval && (!approval.wouldApprove || approval.refusedByGitHub)) return;
  // a re-review that found nothing to review leaves the approval the PR already has standing
  const approvedSha = approval ? approval.sha : ctx.toolState.noReviewNeededSha;
  if (!approvedSha) return;

  const pullNumber = ctx.payload.event.issue_number;
  if (typeof pullNumber !== "number") return;

  const skip = (reason: string): void =>
    log.info(
      `autoMerge: pr=#${pullNumber} approvalSha=${approvedSha.slice(0, 7)} → skipped: ${reason}`
    );

  const refuseUnprotected = async (): Promise<void> => {
    skip("base branch not protected — refusing CI-ungated merge");
    await commentOnce(
      ctx,
      `> ${WARN_PILL} Approved, but not merged: the base branch has no branch protection. Add a rule with at least one required status check so Pullfrog can hand off to auto-merge.`
    );
  };

  const pr = await ctx.octokit.rest.pulls.get({
    owner: ctx.repo.owner,
    repo: ctx.repo.name,
    pull_number: pullNumber,
  });

  if (pr.data.state !== "open") return skip("pr not open");
  if (pr.data.draft) return skip("pr is draft");
  if (pr.data.auto_merge) return skip("auto-merge already enabled");

  const headSha = pr.data.head.sha;
  if (approvedSha !== headSha) return skip(`approval sha != head ${headSha.slice(0, 7)}`);

  const outstanding = await countOutstandingPullfrogThreads(ctx, pullNumber);
  if (outstanding > 0) return skip(`${outstanding} unresolved Pullfrog thread(s)`);

  const reviews = await ctx.octokit.paginate(ctx.octokit.rest.pulls.listReviews, {
    owner: ctx.repo.owner,
    repo: ctx.repo.name,
    pull_number: pullNumber,
    per_page: 100,
  });
  if (!approval && !isApprovalStanding(reviews)) {
    return skip("no review this run, and no approval standing");
  }
  if (hasBlockingHumanReview(reviews)) return skip("human changes requested");
  if (await isSwitchedOff(ctx, pr.data)) return skip("someone switched auto-merge off");

  // a merged workflow runs with the repo's secrets, so an outsider's change to one waits for a person
  const workflowsChanged = await changesWorkflows(ctx, pr.data);
  if (workflowsChanged && !(await isTeamPr(ctx, pr.data))) {
    skip("an outsider's PR changes a workflow file");
    await commentOnce(
      ctx,
      `> ${WARN_PILL} Approved, but not merged: this PR is from a fork and changes a GitHub Actions workflow, so a maintainer needs to merge it.`
    );
    return;
  }

  // GitHub can refuse both calls below on a workflow change made without `workflows`
  const octokit =
    workflowsChanged && ctx.mintMergeToken
      ? createOctokit(await ctx.mintMergeToken())
      : ctx.octokit;

  // hand off to GitHub. enable native auto-merge (waits for required checks +
  // reviews, honors branch protection, expectedHeadOid rejects the enable if the
  // head moved since our read (guards the read→enable window, not the eventual
  // merged head)). a 422 `clean status` or `unstable status` means nothing required is
  // left to wait on → merge now. any other enable failure (e.g. a push-restricted
  // branch that also blocks the app) surfaces at warn via the caller's `.catch`.
  try {
    await yes.mutation({
      run: () =>
        octokit.graphql(ENABLE_AUTO_MERGE, {
          pullRequestId: pr.data.node_id,
          headSha,
        }),
      name: "enablePullRequestAutoMerge",
      retry: retryTransientOctokit,
    })();
    log.info(`autoMerge: pr=#${pullNumber} @ ${headSha.slice(0, 7)} → native auto-merge enabled`);
    await commentOnce(
      ctx,
      `> ${CLEAN_PILL} Approved — auto-merge enabled; GitHub will merge once required checks pass.`
    );
    return;
  } catch (error) {
    if (isHeadChanged(error)) return skip("head moved during enable");
    if (isUnprotectedBase(error)) return refuseUnprotected();
    if (isAutoMergeDisallowed(error)) {
      await commentOnce(
        ctx,
        `> ${WARN_PILL} Approved, but auto-merge is off for this repo. Enable \`Allow auto-merge\` in Settings > General > Pull Requests.`
      );
      return;
    }
    if (!isAlreadyMergeable(error)) throw error;
  }

  // `clean`/`unstable` status = immediately mergeable, which is EITHER a protected branch
  // whose requirements are already met (safe) OR an UNPROTECTED branch with no CI
  // gate at all. a direct merge on the latter would be CI-ungated — the regression
  // native auto-merge exists to avoid, and exactly what the UI/docs promise
  // against. so only direct-merge when the base branch is protected; else refuse
  // (native auto-merge needs branch protection anyway). fail-closed if the
  // metadata read fails.
  const base = await ctx.octokit.rest.repos
    .getBranch({ owner: ctx.repo.owner, repo: ctx.repo.name, branch: pr.data.base.ref })
    .catch(() => null);
  if (!base) return skip("base branch read failed — refusing to merge unverified");
  if (!base.data.protected) return refuseUnprotected();

  // `sha` pins the merge to the reviewed head — GitHub 409s (absorbed by the
  // caller's `.catch`) if a commit landed in the read→merge window, so a TOCTOU
  // push can't slip in.
  const merge = await octokit.rest.pulls.merge({
    owner: ctx.repo.owner,
    repo: ctx.repo.name,
    pull_number: pullNumber,
    sha: headSha,
    merge_method: "squash",
    commit_title: `${pr.data.title} (#${pullNumber})`,
  });
  log.info(
    `autoMerge: pr=#${pullNumber} @ ${headSha.slice(0, 7)} → merged directly ${merge.data.sha?.slice(0, 7)}`
  );
  await comment(
    ctx,
    `> ${CLEAN_PILL} Merged autonomously after Pullfrog approved this PR and resolved all of its own review threads.`
  );
}
